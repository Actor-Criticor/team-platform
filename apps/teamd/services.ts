/**
 * 业务服务层：把「改状态」的操作从 HTTP 路由里抽出来。
 *
 * 分层的意义：
 *  - `http.ts` = 人用的 REST 适配器（解析 URL/JSON → 调服务 → 返回 JSON）
 *  - `agent.ts` = AI 用的固定动作通道（只允许枚举动作 + 严格校验）
 *  - 本文件 = 两边共用的业务实现，**不允许** import http/agent，避免反向依赖
 *
 * 所有会改状态的入口都先过 `validate.ts`。
 *
 * @module teamd/services
 */
import { EV } from '../../packages/protocol/events.ts';
import { CONFLICT_ACTION_LABELS } from '../../packages/protocol/contracts.ts';
import { SubmitError } from '../../packages/core/submit.ts';
import { foldCompute, postComputeRequest, decideComputeRequest, cancelComputeRequest, revokeComputeLease } from './center.ts';
import type { CenterDeps, ComputeRequestView } from './center.ts';
import type { HttpDeps } from './http-types.ts';
import { unifiedDiff } from './diff.ts';
import { isValidPresence } from '../../packages/sync/presence.ts';
import {
  ValidationError,
  requireEnum,
  requireInt,
  requireKnownKeys,
  requireRepoPaths,
  requireString,
  requireStringArray,
} from './validate.ts';
import type {
  CloudSettings,
  Conflict,
  ConflictResolution,
  PresenceState,
  Project,
  Submission,
  TeamEvent,
} from '../../packages/protocol/types.ts';

/** 状态接口里变更列表的条数上限（工作区可能有上万个变更，不能整表序列化）。 */
export const STATUS_CHANGE_LIMIT = 200;
export const MAX_BODY = 4 * 1024 * 1024;

/* ------------------------------ 视图 ------------------------------ */

export function baselineOf(
  deps: HttpDeps,
  projectId: string,
): { snapshotId: string; parent: string | null; files: number; createdAt: number } | null {
  const latest = deps.store.latestSnapshot(projectId);
  if (latest === null) return null;
  return {
    snapshotId: latest.snapshotId!,
    parent: latest.parent,
    files: Object.keys(latest.files).length,
    createdAt: latest.createdAt,
  };
}

export function publicProject(project: Project): Record<string, unknown> {
  return {
    projectId: project.projectId,
    name: project.name,
    leaderId: project.leaderId,
    createdAt: project.createdAt,
    hubUrls: project.hubUrls,
    settings: project.settings,
  };
}

/** 团队仓库的只读描述（不返回令牌）。 */
export function publicCloud(cloud: CloudSettings): Record<string, unknown> {
  return {
    provider: cloud.provider,
    owner: cloud.owner,
    repo: cloud.repo,
    ...(cloud.branch ? { branch: cloud.branch } : {}),
    webUrl: `https://gitee.com/${cloud.owner}/${cloud.repo}`,
    hasToken: cloud.token !== '',
  };
}

export function publicSubmission(item: Submission): Record<string, unknown> {
  return {
    submissionId: item.submissionId,
    author: item.author,
    memberId: item.memberId,
    paths: item.paths,
    message: item.message,
    reviewers: item.reviewers,
    status: item.status,
    createdAt: item.createdAt,
    decidedAt: item.decidedAt,
    decidedBy: item.decidedBy,
    reason: item.reason,
    baseSnapshotId: item.baseSnapshotId,
    snapshotId: item.snapshotId,
  };
}

export function publicConflict(item: Conflict): Record<string, unknown> {
  return {
    conflictId: item.conflictId,
    submissionId: item.submissionId,
    paths: item.paths.map((conflict) => conflict.path),
    detail: item.paths,
    stewardId: item.stewardId,
    status: item.status,
    createdAt: item.createdAt,
    resolvedAt: item.resolvedAt,
    resolution: item.resolution,
    resolvedBy: item.resolvedBy,
    actions: CONFLICT_ACTION_LABELS,
  };
}

export function emptyInbox(): {
  awayForMs: number;
  counts: { messages: number; tasks: number; approvals: number; conflicts: number };
  needDecision: { approvals: number; conflicts: number };
  items: unknown[];
  text: string;
} {
  return {
    awayForMs: 0,
    counts: { messages: 0, tasks: 0, approvals: 0, conflicts: 0 },
    needDecision: { approvals: 0, conflicts: 0 },
    items: [],
    text: '你还没有加入任何项目',
  };
}

/** 工作状态（/api/status 与 agent status 共用）。 */
export function buildStatus(deps: HttpDeps): Record<string, unknown> {
  const state = deps.state();
  const projectId = state.projectId;
  const project = projectId === null ? null : deps.store.getProject(projectId);
  const members = projectId === null ? [] : deps.store.listMembers(projectId);
  const presence = projectId === null ? [] : deps.store.listPresence(projectId);
  const now = Date.now();
  const online = presence.filter((row) => now - row.lastSeen <= 60_000).length;
  const inbox = state.submit === null ? emptyInbox() : state.submit.inbox(deps.config.memberId);
  const pending = projectId === null ? [] : deps.store.listSubmissions(projectId, 'pending');
  const conflicts = projectId === null ? [] : deps.store.listConflicts(projectId, 'open');
  const computeInbox = pendingComputeForMe(deps);
  return {
    ok: true,
    node: {
      nodeId: deps.config.nodeId,
      memberId: deps.config.memberId,
      displayName: deps.config.displayName,
      agentId: deps.agentId(),
      workspaceDir: deps.config.workspaceDir,
    },
    project:
      project === null
        ? null
        : { projectId: project.projectId, name: project.name, leaderId: project.leaderId, settings: project.settings },
    baseline: projectId === null ? null : baselineOf(deps, projectId),
    changes: state.submit === null ? [] : state.submit.listChanges(STATUS_CHANGE_LIMIT),
    changesTotal: state.submit === null ? 0 : state.submit.changeCount(),
    submissions: {
      pending: pending.length,
      // 与消息中心/收件箱一致：指定的审批人 + 目录审批策略的审批人都算
      pendingForMe: inbox.counts.approvals,
      minePending: pending.filter((item) => item.memberId === deps.config.memberId).length,
    },
    conflicts: { open: conflicts.length, list: conflicts.map(publicConflict) },
    members: { total: members.length, online },
    ledger: { total: projectId === null ? 0 : deps.store.listLedger(projectId, 500).length },
    sync: state.sync === null ? { connection: 'disconnected', cursor: 0, outbox: 0 } : state.sync.status(),
    compute: {
      enabled: deps.compute?.enabled ?? false,
      status: deps.compute?.enabled ? deps.compute.status() : null,
      requestsForMe: computeInbox.length,
    },
    inbox: {
      approvals: inbox.needDecision.approvals,
      conflicts: inbox.needDecision.conflicts,
      compute: computeInbox.length,
      text: inbox.text,
    },
    eventCount: projectId === null ? 0 : deps.store.eventCount(projectId),
  };
}

/** 等我处理的算力征集（别人发的广播/定向给我；不含我自己发的）。 */
export function pendingComputeForMe(deps: HttpDeps): ComputeRequestView[] {
  const state = deps.state();
  if (state.projectId === null) return [];
  const memberId = deps.config.memberId;
  const folded = foldCompute(centerFor(deps).recentEvents(800), memberId, Date.now());
  return folded.requests.filter(
    (request) =>
      request.status === 'pending' &&
      request.from !== memberId &&
      (request.to === null || request.to === memberId),
  );
}

export function inboxView(deps: HttpDeps): Record<string, unknown> {
  const state = deps.state();
  const inbox = state.submit === null ? emptyInbox() : state.submit.inbox(deps.config.memberId);
  const compute = pendingComputeForMe(deps);
  return {
    ok: true,
    ...inbox,
    // 算力征集也要进 AI 的收件箱：否则队友的 AI 不知道有请求，只有人在工作台能点
    compute: { pending: compute.length, requests: compute },
  };
}

export function listChangesView(deps: HttpDeps, limit: number): Record<string, unknown> {
  const state = deps.state();
  const pid = state.projectId;
  if (pid === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const submitService = state.submit;
  const changes = submitService === null ? [] : submitService.listChanges(limit);
  const total = submitService === null ? 0 : submitService.changeCount();
  return {
    ok: true,
    baseline: baselineOf(deps, pid),
    changes,
    count: changes.length,
    localBase: state.tracker?.baseSnapshotId ?? null,
    total,
    truncated: total > changes.length,
    scannedAt: state.tracker?.lastScanTime ?? null,
  };
}

/* ------------------------------ 提交 / 同步 ------------------------------ */

/** 提交人输入的审批人 → memberId（只支持一个；允许填显示名或 memberId）。 */
export function resolveReviewers(store: HttpDeps['store'], projectId: string, raw: unknown[]): string[] {
  const members = store.listMembers(projectId).filter((member) => member.status === 'active');
  for (const item of raw) {
    const text = String(item ?? '').trim();
    if (text === '') continue;
    const byId = members.find((member) => member.memberId === text);
    const hit = byId ?? members.find((member) => member.displayName === text);
    if (hit === undefined) continue;
    return [hit.memberId];
  }
  return [];
}

/** 提交（人和 AI 共用；入参在这里做白名单校验）。 */
export function submitChanges(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  if (state.submit === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['message', 'paths', 'reviewers', 'actor'], '提交参数');
  const rawPaths = body.paths === undefined ? undefined : requireRepoPaths(body.paths);
  const changes = state.submit.changeCount();
  const count = rawPaths === undefined ? changes : rawPaths.length;
  const message = requireString(body.message, '提交说明', {
    max: 2000,
    optional: true,
    allowEmpty: true,
  }) || `提交 ${count} 个文件`;
  const reviewerInput = requireStringArray(body.reviewers, '审批人', { maxItems: 5, maxLength: 200 });
  const reviewers = resolveReviewers(deps.store, state.projectId, reviewerInput);
  // 明确指定了审批人却解析不到：绝不能静默按"无审批人"直接合入，否则提交人以为在等审批，
  // 审批人却永远收不到卡片。让用户重新选（通常是队友还没同步到本机成员列表）。
  if (reviewers.length === 0 && reviewerInput.some((item) => String(item ?? '').trim() !== '')) {
    throw new SubmitError(
      'BAD_REVIEWER',
      '找不到指定的审批人（队友可能还没同步到本机），请刷新成员列表后重新选择',
    );
  }
  const outcome = state.submit.submit({
    paths: rawPaths,
    message,
    reviewers: reviewers.length > 0 ? reviewers : undefined,
  });
  return { ok: outcome.ok, ...outcome };
}

/** 更新仓库：拉事件 → 落地文件 → 干掉基线（有本地改动时不动基线）。 */
export async function pullRepo(deps: HttpDeps): Promise<Record<string, unknown>> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const pulled = state.sync === null ? { pulled: 0 } : await state.sync.pullOnce();
  const materialized = deps.materializeSnapshot();
  state.tracker?.refresh();
  const latest = deps.store.latestSnapshot(state.projectId);
  if (latest !== null && state.tracker !== null && state.tracker.changes().length === 0) {
    state.tracker.setBase(latest);
  }
  return { ok: true, updated: pulled.pulled, materialized, base: state.tracker?.baseSnapshotId ?? null };
}

/** 提醒审批人（只发消息事件，不改状态、不自动通过）。 */
export function remindSubmission(deps: HttpDeps, submissionId: string): Record<string, unknown> {
  const submission = deps.store.getSubmission(submissionId);
  if (submission === null) throw new SubmitError('NO_SUBMISSION', '提交不存在');
  deps.remind(submission);
  return { ok: true, message: '已提醒审批人' };
}

/** 台账追加（AI 工具用，走白名单校验）。 */
export function ledgerAppend(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['kind', 'body', 'refs', 'supersedes'], '台账参数');
  const kind = requireEnum(
    body.kind,
    ['assumption', 'symbol', 'param', 'result', 'decision', 'pending', 'blocker'],
    'kind',
  );
  const text = requireString(body.body, '正文', { max: 4000 });
  const refs = requireStringArray(body.refs, 'refs', { maxItems: 50, maxLength: 512 });
  const entry = deps.ledger.append({
    projectId: state.projectId,
    kind: kind as never,
    body: text,
    refs,
    author: deps.config.displayName,
    supersedes: typeof body.supersedes === 'string' ? body.supersedes : null,
  });
  return { ok: true, entry };
}

/* ------------------------------ 冲突 ------------------------------ */

export type ConflictEntryInfo = { hash: string; size?: number } | null;

/** 读 CAS 里的文本内容（二进制返回 null），最多取 4000 字符。 */
export function readEntryText(deps: HttpDeps, entry: ConflictEntryInfo): string | null {
  if (entry === null || entry === undefined) return null;
  try {
    if (!deps.cas.has(entry.hash)) return null;
    const text = deps.cas.get(entry.hash).toString('utf8');
    if (text.includes('\u0000')) return null;
    return text.slice(0, 4000);
  } catch {
    return null;
  }
}

/** 裁决/预览前补齐暂存文件内容（远端提交的文件可能还没同步到本机）。 */
export async function ensureStagedContent(deps: HttpDeps, submissionId: string): Promise<void> {
  const submission = deps.store.getSubmission(submissionId);
  const state = deps.state();
  if (submission === null || submission.staged === null || state.sync === null) return;
  const missing = Object.values(submission.staged.files)
    .map((entry) => entry.hash)
    .filter((hash) => !deps.cas.has(hash));
  if (missing.length === 0) return;
  const failed = await state.sync.ensureBlobs(missing);
  if (failed.length > 0) {
    throw new SubmitError('BLOB_MISSING', `缺少 ${failed.length} 个文件内容（可能队友还没同步上来），请稍后重试`);
  }
}

/** 冲突预览（行级 diff + 两边文件元信息）。 */
export function buildConflictPreview(deps: HttpDeps, conflictId: string): Record<string, unknown> {
  const conflict = deps.store.getConflict(conflictId);
  if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
  const submission = deps.store.getSubmission(conflict.submissionId);
  const head = deps.store.latestSnapshot(conflict.projectId);
  const earlierName = head?.author ?? '先提交者';
  const laterName = submission?.author ?? '后提交者';
  const entries = conflict.paths.map((item) => {
    const earlierText = readEntryText(deps, item.head);
    const laterText = readEntryText(deps, item.mine);
    const earlierBinary = item.head !== null && earlierText === null;
    const laterBinary = item.mine !== null && laterText === null;
    const diff = unifiedDiff(earlierText, laterText);
    return {
      path: item.path,
      earlier: { exists: item.head !== null, size: item.head?.size ?? null, binary: earlierBinary },
      later: { exists: item.mine !== null, size: item.mine?.size ?? null, binary: laterBinary },
      binary: earlierBinary || laterBinary,
      identical: diff.identical,
      truncated: diff.truncated,
      stats: { add: diff.add, remove: diff.remove },
      rows: diff.rows,
    };
  });
  return {
    conflictId,
    submissionId: conflict.submissionId,
    earlierName,
    laterName,
    status: conflict.status,
    entries,
  };
}

/** 冲突处理结果通知当事人。 */
export function notifyConflictResolution(deps: HttpDeps, conflict: Conflict | null, action: ConflictResolution): void {
  if (conflict === null) return;
  const submission = deps.store.getSubmission(conflict.submissionId);
  const head = deps.store.latestSnapshot(conflict.projectId);
  const members = deps.store.listMembers(conflict.projectId);
  const laterMember = submission?.memberId ?? null;
  const earlierMember =
    head === null ? null : (members.find((member) => member.displayName === head.author)?.memberId ?? null);
  const notify = (memberId: string | null, text: string): void => {
    if (memberId === null || memberId === '') return;
    deps.bus.emit(
      EV.MESSAGE_POSTED,
      {
        channel: 'human',
        kind: 'conflict-result',
        text,
        refs: [`conflict:${conflict.conflictId}`],
        mention: [memberId],
      },
      [`conflict:${conflict.conflictId}`],
    );
  };
  if (action === 'rejectA' || action === 'reject') {
    notify(laterMember, action === 'reject' ? '冲突处理：本次提交被拒绝，主干未改动' : '冲突处理：你的提交被退回，主干保留先到版本');
    return;
  }
  if (action === 'rejectB') {
    notify(laterMember, '冲突处理：已采用你的版本，主干已更新');
    notify(earlierMember, '冲突处理：你先前合入的版本被后提交者覆盖');
    return;
  }
  notify(laterMember, '冲突处理：已合并，主干已更新');
  notify(earlierMember, '冲突处理：你的改动与队友改动已合并入主干');
}

/** 裁决冲突（校验动作枚举）。 */
export function resolveConflictBy(
  deps: HttpDeps,
  conflictId: string,
  rawAction: unknown,
): Record<string, unknown> {
  const labels = Object.keys(CONFLICT_ACTION_LABELS) as ConflictResolution[];
  const action = requireEnum(rawAction, labels as string[], 'action') as ConflictResolution;
  const state = deps.state();
  if (state.submit === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const conflict = deps.store.getConflict(conflictId);
  if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
  return (async () => {
    await ensureStagedContent(deps, conflict.submissionId);
    const result = state.submit!.resolveConflict(conflictId, action, deps.config.memberId);
    notifyConflictResolution(deps, conflict, action);
    return { ok: result.ok, ...result };
  })() as unknown as Record<string, unknown>;
}

/** 把合并任务交给负责人的 AI（发一条带操作指引的消息）。 */
export function delegateConflict(deps: HttpDeps, conflictId: string): Record<string, unknown> {
  const conflict = deps.store.getConflict(conflictId);
  if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
  const submission = deps.store.getSubmission(conflict.submissionId);
  const stewardId = conflict.stewardId ?? deps.store.getProject(conflict.projectId)?.leaderId ?? null;
  deps.bus.emit(
    EV.MESSAGE_POSTED,
    {
      channel: 'human',
      kind: 'conflict-delegate',
      text:
        `冲突 ${conflictId} 已交给你的 AI 合并：` +
        `先调用 team_conflict_preview 看双方内容，把合并结果写进工作区后 team_submit；` +
        `确认解决后调用 team_conflict_resolve(action="merged")。`,
      refs: [`conflict:${conflictId}`],
      mention: stewardId === null ? [] : [stewardId],
    },
    [`conflict:${conflictId}`],
  );
  return {
    ok: true,
    conflictId,
    message: '已把合并任务交给你的 AI。打开一个会话，对它说「合并冲突」即可。',
    paths: conflict.paths.map((item) => item.path),
    laterAuthor: submission?.author ?? null,
  };
}

/* ------------------------------ 算力 ------------------------------ */

export type ServiceResult = { status: number; body: Record<string, unknown> };

function centerFor(deps: HttpDeps): CenterDeps {
  return deps.center;
}

/** 在场状态：没开算力时固定正常；开算力时离开 busy / 转离线需要确认。 */
export function setPresenceState(deps: HttpDeps, rawInput: unknown): ServiceResult {
  const body = requireKnownKeys(rawInput, ['state', 'confirm', 'aiApproved'], '在场状态参数');
  const next = requireString(body.state, 'state', { max: 16 });
  if (!isValidPresence(next)) throw new SubmitError('BAD_STATE', `未知在场状态：${next}`);
  const state = deps.state();
  const computeOn = deps.compute?.enabled === true;
  if (!computeOn) {
    if (next !== 'present') {
      return {
        status: 409,
        body: { ok: false, code: 'COMPUTE_OFF', error: '未开启算力模块，本机状态固定为「正常」，不需要调整。' },
      };
    }
    state.sync?.setPresence('present');
    return { status: 200, body: { ok: true, state: 'present', fixed: true } };
  }
  const current = state.sync?.presenceState ?? 'present';
  const needsConfirm = (current === 'busy' && next === 'present') || (next === 'away' && current !== 'away');
  if (needsConfirm && body.aiApproved !== true && body.confirm !== true) {
    const error =
      next === 'away'
        ? current === 'busy'
          ? '解除「繁忙」并转为「离线」后，队友可向这台电脑无限制征集算力。\n\n请确认这台电脑其他进程占用资源稳定。'
          : '转为「离线」后，队友可向这台电脑无限制征集算力。\n\n请确认这台电脑其他进程占用资源稳定。'
        : '解除「繁忙」后会重新收到算力征集请求。\n\n请确认这台电脑有富余算力。';
    return {
      status: 409,
      body: { ok: false, code: 'PRESENCE_NEEDS_CONFIRM', needsConfirm: true, target: next, error },
    };
  }
  state.sync?.setPresence(next as PresenceState);
  deps.compute.setState(next as PresenceState);
  deps.bus.emit(EV.PRESENCE_CHANGED, { memberId: deps.config.memberId, state: next }, [`member:${deps.config.memberId}`]);
  return { status: 200, body: { ok: true, state: next } };
}

/** 征集算力（AI/前端共用；资源量和用途都做范围校验）。 */
export function requestCompute(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['cpu', 'memoryMb', 'purpose', 'to'], '算力征集参数');
  const cpu = requireInt(body.cpu, 'cpu', { min: 1, max: 256 });
  const memoryMb = requireInt(body.memoryMb, 'memoryMb', { min: 64, max: 1024 * 1024 });
  const purpose = requireString(body.purpose, '用途', { max: 200 });
  const to = body.to === undefined || body.to === null ? null : requireString(body.to, 'to', { max: 128 });
  const members = deps.store.listMembers(state.projectId);
  const me = members.find((member) => member.memberId === deps.config.memberId);
  if (to !== null && !members.some((member) => member.memberId === to)) {
    throw new ValidationError('BAD_INPUT', 'to 不是本项目成员');
  }
  const request = postComputeRequest(centerFor(deps), {
    from: deps.config.memberId,
    fromName: me?.displayName ?? deps.config.displayName,
    to,
    cpu,
    memoryMb,
    purpose,
  });
  return { ok: true, request };
}

export function decideCompute(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['requestId', 'accept', 'minutes'], '算力决策参数');
  const requestId = requireString(body.requestId, 'requestId', { max: 128 });
  const accept = body.accept !== false;
  const minutes = body.minutes === undefined || body.minutes === null ? null : requireInt(body.minutes, 'minutes', { min: 1, max: 24 * 60 });
  const folded = foldCompute(centerFor(deps).recentEvents(800), deps.config.memberId, Date.now());
  const request = folded.requests.find((item) => item.requestId === requestId);
  if (request === undefined) throw new SubmitError('NO_REQUEST', '算力征集不存在');
  if (request.status !== 'pending') throw new SubmitError('REQUEST_CLOSED', '这条征集已经有结果了');
  if (request.from === deps.config.memberId) throw new SubmitError('SELF_REQUEST', '不能给自己征集算力');
  const members = deps.store.listMembers(state.projectId);
  const me = members.find((member) => member.memberId === deps.config.memberId);
  const borrower = members.find((member) => member.memberId === request.from);
  const lease = decideComputeRequest(centerFor(deps), {
    by: deps.config.memberId,
    byName: me?.displayName ?? deps.config.displayName,
    request: {
      requestId: request.requestId,
      from: request.from,
      fromName: request.fromName,
      to: request.to,
      cpu: request.cpu,
      memoryMb: request.memoryMb,
      purpose: request.purpose,
      createdAt: request.createdAt,
    },
    accept,
    minutes,
    borrowerName: borrower?.displayName ?? request.fromName,
  });
  return { ok: true, accepted: lease !== null, lease };
}

export function cancelRequest(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['requestId'], '撤回参数');
  const requestId = requireString(body.requestId, 'requestId', { max: 128 });
  const folded = foldCompute(centerFor(deps).recentEvents(800), deps.config.memberId, Date.now());
  const request = folded.requests.find((item) => item.requestId === requestId);
  if (request === undefined) throw new SubmitError('NO_REQUEST', '征集不存在');
  if (request.from !== deps.config.memberId) throw new SubmitError('NOT_OWNER', '只能撤回自己发出的征集');
  if (request.status !== 'pending') throw new SubmitError('REQUEST_CLOSED', '这条征集已经有结果了');
  const members = deps.store.listMembers(state.projectId);
  const me = members.find((member) => member.memberId === deps.config.memberId);
  cancelComputeRequest(centerFor(deps), {
    requestId,
    by: deps.config.memberId,
    byName: me?.displayName ?? deps.config.displayName,
  });
  return { ok: true, message: '已撤回征集' };
}

export function revokeLease(deps: HttpDeps, rawInput: unknown): Record<string, unknown> {
  const state = deps.state();
  if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
  const body = requireKnownKeys(rawInput, ['leaseId', 'reason'], '结束租约参数');
  const leaseId = requireString(body.leaseId, 'leaseId', { max: 128 });
  const reason = requireString(body.reason, 'reason', { max: 200, optional: true, allowEmpty: true }) || '手动结束';
  const folded = foldCompute(centerFor(deps).recentEvents(800), deps.config.memberId, Date.now());
  const lease = folded.leases.find((item) => item.leaseId === leaseId);
  if (lease === undefined) throw new SubmitError('NO_LEASE', '租约不存在或已结束');
  if (lease.lenderMember !== deps.config.memberId && lease.borrowerMember !== deps.config.memberId) {
    throw new SubmitError('NOT_PARTY', '只能结束与自己相关的租约');
  }
  const members = deps.store.listMembers(state.projectId);
  const me = members.find((member) => member.memberId === deps.config.memberId);
  revokeComputeLease(centerFor(deps), {
    leaseId,
    by: deps.config.memberId,
    byName: me?.displayName ?? deps.config.displayName,
    reason,
    lease,
  });
  return { ok: true };
}

/** 算力区数据：本机代持任务 + 出借中的租约。 */
export function computeJobsView(deps: HttpDeps): Record<string, unknown> {
  const memberId = deps.config.memberId;
  const folded = foldCompute(centerFor(deps).recentEvents(800), memberId, Date.now());
  const leases = folded.leases
    .filter((lease) => lease.lenderMember === memberId)
    .map((lease) => {
      const request = folded.requests.find((item) => item.requestId === lease.requestId);
      return {
        kind: 'lease',
        leaseId: lease.leaseId,
        purpose: lease.purpose || request?.purpose || '未说明',
        borrowerName: lease.borrowerName,
        cpu: lease.cpu,
        memoryMb: lease.memoryMb,
        minutes: lease.minutes,
        grantedAt: lease.grantedAt,
        expiresAt: lease.expiresAt,
        remainingMs: Math.max(0, lease.expiresAt - Date.now()),
      };
    });
  return {
    ok: true,
    enabled: deps.compute?.enabled === true,
    jobs: deps.compute?.enabled === true ? deps.compute.jobs() : [],
    leases,
  };
}
