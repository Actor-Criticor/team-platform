/**
 * 事件投影器：把事件回放到本地状态（成员、队长、目录负责人、设置、台账、提交、冲突）。
 *
 * 纯函数式依赖注入：只依赖 store / projectId / log，不持有任何服务实例，
 * 因此可在测试里单独驱动，不必起整个 teamd。
 *
 * 设计约束：
 *  - 幂等：同一事件重复回放不产生重复行（成员/提交/冲突/台账都有存在性检查）
 *  - 只做「本地状态镜像」，不做业务决策（业务在 SubmitService / Ledger 里）
 *  - 单个事件失败只记 warn，不中断后续回放
 *
 * @module teamd/projector
 */
import { EV } from '../../packages/protocol/events.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import type { Logger } from '../../packages/protocol/contracts.ts';
import type {
  Conflict,
  Manifest,
  ProjectSettings,
  TeamEvent,
} from '../../packages/protocol/types.ts';

export type ProjectionDeps = {
  store: SqliteStore;
  /** 当前项目；null 时直接跳过（还没加入任何项目） */
  projectId: string | null;
  log: Logger;
};

/**
 * 回放一个事件到本地状态。
 * @param deps 依赖
 * @param event 待回放事件
 */
/**
 * 修复历史回放顺序造成的"终态丢失"：
 * 0.4.1 之前/之中，Gitee 事件按新→旧回放，`submit.accepted` 可能先于 `submit.requested`
 * 被消费（当时 submission 还不存在，于是被忽略），之后提交永远停在 pending。
 * 启动时按 lamport 升序重放所有终态事件（accepted/rejected/conflict.resolved）：
 * 对已经 pending/open 的记录是幂等的，能把上述历史残留修正回来。
 */
export function repairProjection(deps: ProjectionDeps): number {
  const { store, projectId } = deps;
  if (projectId === null) return 0;
  const total = store.eventCount(projectId);
  if (total === 0) return 0;
  const events = store.latestEvents(projectId, total);
  let replayed = 0;
  for (const event of events) {
    if (
      event.type !== EV.SUBMIT_ACCEPTED &&
      event.type !== EV.SUBMIT_REJECTED &&
      event.type !== EV.CONFLICT_RESOLVED
    ) {
      continue;
    }
    applyEventProjection(deps, event);
    replayed += 1;
  }
  if (replayed > 0) deps.log.info('已重放历史终态事件', { replayed });
  return replayed;
}

export function applyEventProjection(deps: ProjectionDeps, event: TeamEvent): void {
  const { store, projectId, log } = deps;
  if (projectId === null) return;
  const project = store.getProject(projectId);
  if (project === null) return;
  const payload = (event.payload ?? {}) as Record<string, any>;
  try {
    if (event.type === EV.MEMBER_JOINED) {
      if (typeof payload.memberId !== 'string') return;
      if (store.getMember(projectId, payload.memberId) === null) {
        store.putMember({
          projectId,
          memberId: payload.memberId,
          displayName: String(payload.displayName ?? payload.memberId),
          role: payload.role === 'leader' ? 'leader' : 'member',
          deviceName: String(payload.deviceName ?? ''),
          publicKey: String(payload.publicKey ?? ''),
          joinedAt: event.createdAt,
          leftAt: null,
          status: 'active',
        });
      }
      if (payload.role === 'leader' && project.leaderId === '') {
        store.putProject({ ...project, leaderId: payload.memberId });
      }
      return;
    }
    if (event.type === EV.MEMBER_LEFT || event.type === EV.MEMBER_REMOVED) {
      if (typeof payload.memberId !== 'string') return;
      store.setMemberStatus(
        projectId,
        payload.memberId,
        event.type === EV.MEMBER_LEFT ? 'left' : 'removed',
      );
      return;
    }
    if (event.type === EV.MEMBER_RENAMED) {
      if (typeof payload.memberId !== 'string' || typeof payload.displayName !== 'string') return;
      store.renameMember(projectId, payload.memberId, payload.displayName);
      return;
    }
    if (event.type === EV.LEADER_TRANSFERRED) {
      if (typeof payload.to !== 'string') return;
      store.putProject({ ...project, leaderId: payload.to });
      const target = store.getMember(projectId, payload.to);
      if (target !== null) store.putMember({ ...target, role: 'leader' });
      return;
    }
    if (event.type === EV.STEWARD_SET) {
      const dirPath = String(payload.path ?? '');
      const memberId = String(payload.memberId ?? '');
      if (memberId === '') return;
      const stewards = project.settings.stewards.filter((item) => item.path !== dirPath);
      stewards.push({ path: dirPath, memberId });
      store.updateProjectSettings(projectId, { ...project.settings, stewards });
      return;
    }
    if (event.type === EV.PROJECT_SETTINGS_CHANGED && payload.settings !== undefined) {
      store.updateProjectSettings(projectId, payload.settings as ProjectSettings);
      return;
    }
    if (event.type === EV.LEDGER_APPENDED) {
      if (typeof payload.entryId !== 'string') return;
      const existing = store.listLedger(projectId, 1000);
      if (existing.some((entry) => entry.entryId === payload.entryId)) return;
      store.appendLedger({
        entryId: payload.entryId,
        projectId,
        kind: String(payload.kind ?? 'pending') as never,
        body: String(payload.body ?? ''),
        refs: Array.isArray(payload.refs) ? (payload.refs as string[]) : event.refs,
        author: String(payload.author ?? event.actor.memberId ?? '队友'),
        createdAt: Number(payload.createdAt ?? event.createdAt),
        supersedes: typeof payload.supersedes === 'string' ? payload.supersedes : null,
      });
      return;
    }
    if (event.type === EV.SUBMIT_REQUESTED) {
      if (typeof payload.submissionId !== 'string') return;
      if (store.getSubmission(payload.submissionId) !== null) return;
      store.putSubmission({
        submissionId: payload.submissionId,
        projectId,
        author: String(payload.author ?? payload.memberId ?? '队友'),
        memberId: String(payload.memberId ?? ''),
        paths: Array.isArray(payload.paths) ? (payload.paths as string[]) : [],
        message: String(payload.message ?? ''),
        reviewers: Array.isArray(payload.reviewers) ? (payload.reviewers as string[]) : [],
        status: 'pending',
        createdAt: Number(payload.createdAt ?? event.createdAt),
        decidedAt: null,
        decidedBy: null,
        reason: null,
        baseSnapshotId: typeof payload.baseSnapshotId === 'string' ? payload.baseSnapshotId : null,
        snapshotId: null,
        staged: (payload.staged ?? null) as Manifest | null,
      });
      return;
    }
    if (event.type === EV.CONFLICT_DETECTED) {
      if (typeof payload.conflictId !== 'string') return;
      const mine = (payload.mine ?? null) as Manifest | null;
      const info = (payload.submission ?? {}) as Record<string, unknown>;
      const submissionId = String(payload.submissionId ?? info.submissionId ?? '');
      if (submissionId !== '' && store.getSubmission(submissionId) === null) {
        store.putSubmission({
          submissionId,
          projectId,
          author: String(info.author ?? '队友'),
          memberId: String(info.memberId ?? ''),
          paths: Array.isArray(info.paths) ? (info.paths as string[]) : [],
          message: String(info.message ?? ''),
          reviewers: Array.isArray(info.reviewers) ? (info.reviewers as string[]) : [],
          status: 'pending',
          createdAt: Number(info.createdAt ?? event.createdAt),
          decidedAt: null,
          decidedBy: null,
          reason: '冲突待裁决',
          baseSnapshotId: typeof info.baseSnapshotId === 'string' ? info.baseSnapshotId : null,
          snapshotId: null,
          staged: mine,
        });
      }
      if (store.getConflict(payload.conflictId) === null) {
        store.putConflict({
          conflictId: payload.conflictId,
          projectId,
          submissionId,
          paths: Array.isArray(payload.paths) ? payload.paths : [],
          stewardId: typeof payload.stewardId === 'string' ? payload.stewardId : null,
          status: 'open',
          createdAt: event.createdAt,
          resolvedAt: null,
          resolution: null,
          resolvedBy: null,
        });
      }
      return;
    }
    if (event.type === EV.SUBMIT_ACCEPTED || event.type === EV.SUBMIT_REJECTED) {
      if (typeof payload.submissionId !== 'string') return;
      const submission = store.getSubmission(payload.submissionId);
      if (submission === null || submission.status !== 'pending') return;
      store.updateSubmission({
        ...submission,
        status: event.type === EV.SUBMIT_ACCEPTED ? 'accepted' : 'rejected',
        decidedAt: event.createdAt,
        decidedBy: typeof payload.by === 'string' ? payload.by : null,
        reason: typeof payload.reason === 'string' ? payload.reason : null,
        snapshotId:
          typeof payload.snapshotId === 'string' ? payload.snapshotId : submission.snapshotId,
        staged: null,
      });
      return;
    }
    if (event.type === EV.CONFLICT_RESOLVED) {
      if (typeof payload.conflictId !== 'string') return;
      const conflict = store.getConflict(payload.conflictId);
      if (conflict === null || conflict.status !== 'open') return;
      store.updateConflict({
        ...conflict,
        status: 'resolved',
        resolvedAt: event.createdAt,
        resolution: (payload.action ?? null) as Conflict['resolution'],
        resolvedBy: event.actor.memberId,
      });
      return;
    }
  } catch (error) {
    log.warn('事件回放失败', { type: event.type, error: (error as Error).message });
  }
}
