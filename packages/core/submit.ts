/**
 * 提交 / 审批 / 冲突裁决。
 *
 * 不变量：主干永不被「基于旧基线的提交」静默覆盖。
 * 冲突一律上报（负责人 → 队长），AI 只给快捷动作，执行前必须人确认。
 */
import { canonicalJson, sha256Hex } from '../platform/encoding.ts';
import { matchLongestPrefix, pathKey } from '../platform/path.ts';
import { EV } from '../protocol/events.ts';
import { sealManifest } from './manifest.ts';
import { describeConflicts, lineMerge, mergeThreeWay, uniqueConflictPaths } from './merge.ts';
import { diffStat, summarizeManifestChange, unifiedDiff } from './diffstat.ts';
import { createLogger, silentLogger } from './log.ts';
import type { CAS, EventBus, Logger, Store } from '../protocol/contracts.ts';
import type {
  Actor,
  Conflict,
  ConflictResolution,
  FileEntry,
  InboxSummary,
  Manifest,
  MergeConflict,
  Project,
  Submission,
  WorkEntry,
} from '../protocol/types.ts';
import type { WorkstateTracker } from './workstate.ts';

export type SubmitServiceOptions = {
  store: Store;
  cas: CAS;
  bus: EventBus;
  tracker: WorkstateTracker;
  projectId: string;
  memberId: string;
  displayName: string;
  log?: Logger;
  /**
   * 提交真正落入主干后，把新快照里本地缺失的文件补到工作副本。
   * 审批人/冲突裁决人本机可能没有提交者的文件；不补的话基线推进后这些文件会被当成删除。
   */
  materialize?: () => void;
};

export type SubmitInput = {
  paths?: string[];
  message: string;
  reviewers?: string[];
  actor?: Actor;
};

export type SubmitOutcome =
  | {
      ok: true;
      status: 'accepted';
      submissionId: string;
      snapshotId: string;
      summary: string;
      autoMerged: string[];
    }
  | { ok: true; status: 'pending'; submissionId: string; reviewers: string[]; summary: string }
  | {
      ok: false;
      status: 'conflict';
      submissionId: string;
      conflictId: string;
      conflicts: MergeConflict[];
      stewardId: string | null;
      message: string;
    };

export class SubmitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SubmitError';
    this.code = code;
  }
}

export class SubmitService {
  private store: Store;
  private cas: CAS;
  private bus: EventBus;
  private tracker: WorkstateTracker;
  private projectId: string;
  private memberId: string;
  private displayName: string;
  private log: Logger;
  private materialize: (() => void) | null;
  /**
   * 增删行统计的记忆表：键是 `baseHash|hash`。
   * 一张快照里成百上千个文件，不记忆的话每次读变更都要把内容从 CAS 拉出来再算 diff。
   */
  private readonly diffStatCache = new Map<string, { add: number; del: number }>();

  constructor(options: SubmitServiceOptions) {
    this.store = options.store;
    this.cas = options.cas;
    this.bus = options.bus;
    this.tracker = options.tracker;
    this.projectId = options.projectId;
    this.memberId = options.memberId;
    this.displayName = options.displayName;
    this.log = options.log ?? silentLogger();
    this.materialize = options.materialize ?? null;
  }

  /* --------------------------- 提交主流程 --------------------------- */

  submit(input: SubmitInput): SubmitOutcome {
    const project = this.requireProject();
    const message = String(input.message ?? '').trim();
    if (message === '') throw new SubmitError('EMPTY_MESSAGE', '提交必须写说明');

    this.tracker.refresh();
    const head = this.store.latestSnapshot(this.projectId);
    const base = this.tracker.baseManifest();
    const changes =
      input.paths && input.paths.length > 0 ? this.tracker.changesFor(input.paths) : this.tracker.changes();

    if (changes.length === 0) {
      throw new SubmitError('NOTHING_TO_SUBMIT', '没有可提交的变更（工作副本与主干一致）');
    }

    const mine = this.buildMineManifest(head, changes, message);
    const actor = input.actor ?? this.humanActor();
    const merge = mergeThreeWay({ base, head, mine }, {
      author: this.displayName,
      message,
      createdAt: Date.now(),
    });

    const now = Date.now();
    const submissionId = this.nextId('s', { paths: changes.map((c) => c.path), message, at: now });
    const reviewers = this.resolveReviewers(project, input.reviewers ?? [], changes.map((c) => c.path));
    const summary = summarizeManifestChange(base, mine, (hash) => this.tryText(hash) ?? '').text;

    if (!merge.ok) {
      const conflict = this.openConflict({
        submissionId,
        conflicts: merge.conflicts,
        mine,
        base,
        message,
        reviewers,
        paths: changes.map((c) => c.path),
      });
      this.log.warn('提交冲突，已上报', {
        submissionId,
        stewardId: conflict.stewardId,
        paths: conflict.paths.map((p) => p.path),
      });
      return {
        ok: false,
        status: 'conflict',
        submissionId,
        conflictId: conflict.conflictId,
        conflicts: merge.conflicts,
        stewardId: conflict.stewardId,
        message: `${describeConflicts(merge.conflicts)}；已上报${
          conflict.stewardId === null ? '队长' : `负责人 ${conflict.stewardId}`
        }，主干未被改动`,
      };
    }

    if (reviewers.length > 0) {
      const submission: Submission = {
        submissionId,
        projectId: this.projectId,
        author: this.displayName,
        memberId: this.memberId,
        paths: changes.map((c) => c.path),
        message,
        reviewers,
        status: 'pending',
        createdAt: now,
        decidedAt: null,
        decidedBy: null,
        reason: null,
        baseSnapshotId: base?.snapshotId ?? null,
        snapshotId: null,
        staged: merge.manifest,
      };
      this.store.putSubmission(submission);
      this.bus.emit(
        EV.SUBMIT_REQUESTED,
        {
          submissionId,
          paths: submission.paths,
          reviewers,
          message,
          summary,
          baseSnapshotId: submission.baseSnapshotId,
          // 带上暂存清单与作者信息：别的机器据此重建这条待审批记录
          author: submission.author,
          memberId: submission.memberId,
          createdAt: submission.createdAt,
          staged: submission.staged,
        },
        [
          `sub:${submissionId}`,
          ...submission.paths.map((relPath) => `file:${relPath}`),
          ...(base?.snapshotId ? [`snap:${base.snapshotId}`] : []),
        ],
        actor,
      );
      return { ok: true, status: 'pending', submissionId, reviewers, summary };
    }

    const committed = this.commitManifest(merge.manifest, actor, submissionId);
    this.store.putSubmission({
      submissionId,
      projectId: this.projectId,
      author: this.displayName,
      memberId: this.memberId,
      paths: changes.map((c) => c.path),
      message,
      reviewers: [],
      status: 'accepted',
      createdAt: now,
      decidedAt: now,
      decidedBy: this.memberId,
      reason: null,
      baseSnapshotId: base?.snapshotId ?? null,
      snapshotId: committed.snapshotId,
      staged: null,
    });
    this.bus.emit(
      EV.SUBMIT_ACCEPTED,
      {
        submissionId,
        snapshotId: committed.snapshotId,
        paths: changes.map((c) => c.path),
        message,
        summary,
        autoMerged: merge.autoMerged,
      },
      [`sub:${submissionId}`, `snap:${committed.snapshotId}`, ...changes.map((c) => `file:${c.path}`)],
      actor,
    );
    this.afterCommit(committed);
    return {
      ok: true,
      status: 'accepted',
      submissionId,
      snapshotId: committed.snapshotId!,
      summary,
      autoMerged: merge.autoMerged,
    };
  }

  /* ----------------------------- 审批 ----------------------------- */

  approve(
    submissionId: string,
    by: string,
    reason: string | null = null,
  ): { ok: boolean; snapshotId?: string; conflictId?: string; message: string } {
    const submission = this.requirePending(submissionId);
    if (submission.staged === null) {
      throw new SubmitError('NO_STAGED', '该提交没有暂存内容（可能是冲突待裁决）');
    }
    const head = this.store.latestSnapshot(this.projectId);
    const base =
      submission.baseSnapshotId === null
        ? null
        : this.store.getSnapshot(this.projectId, submission.baseSnapshotId);
    const merge = mergeThreeWay({ base, head, mine: submission.staged }, {
      author: this.displayName,
      message: submission.message,
      createdAt: Date.now(),
    });

    if (!merge.ok) {
      const conflict = this.openConflict({
        submissionId,
        conflicts: merge.conflicts,
        mine: submission.staged,
        base,
        message: submission.message,
        reviewers: submission.reviewers,
        paths: submission.paths,
      });
      return {
        ok: false,
        conflictId: conflict.conflictId,
        message: `${describeConflicts(merge.conflicts)}：审批期间主干又变了，已重新上报`,
      };
    }

    const committed = this.commitManifest(merge.manifest, this.actorOf(by), submissionId);
    this.store.updateSubmission({
      ...submission,
      status: 'accepted',
      decidedAt: Date.now(),
      decidedBy: by,
      reason,
      snapshotId: committed.snapshotId,
      staged: null,
    });
    this.bus.emit(
      EV.SUBMIT_ACCEPTED,
      {
        submissionId,
        snapshotId: committed.snapshotId,
        paths: submission.paths,
        message: submission.message,
        by,
        reason,
      },
      [`sub:${submissionId}`, `snap:${committed.snapshotId}`],
      this.actorOf(by),
    );
    this.afterCommit(committed);
    return { ok: true, snapshotId: committed.snapshotId!, message: `已接受，快照 ${committed.snapshotId}` };
  }

  reject(submissionId: string, by: string, reason: string | null): { ok: boolean; message: string } {
    const submission = this.requirePending(submissionId);
    // 退回理由不是必填：具体沟通在团队自己的渠道里进行
    const text = String(reason ?? '').trim();
    this.store.updateSubmission({
      ...submission,
      status: 'rejected',
      decidedAt: Date.now(),
      decidedBy: by,
      reason: text,
      staged: null,
    });
    this.bus.emit(
      EV.SUBMIT_REJECTED,
      { submissionId, paths: submission.paths, message: submission.message, by, reason: text },
      [`sub:${submissionId}`],
      this.actorOf(by),
    );
    return { ok: true, message: `已拒绝：${text}` };
  }

  /* --------------------------- 冲突裁决 --------------------------- */

  resolveConflict(
    conflictId: string,
    action: ConflictResolution,
    by: string,
  ): { ok: boolean; snapshotId?: string; message: string } {
    const conflict = this.store.getConflict(conflictId);
    if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
    if (conflict.status !== 'open') throw new SubmitError('CONFLICT_CLOSED', '该冲突已处理');
    const submission = this.store.getSubmission(conflict.submissionId);
    if (submission === null) throw new SubmitError('NO_SUBMISSION', '冲突对应的提交不存在');
    const head = this.store.latestSnapshot(this.projectId);
    const headFiles = head?.files ?? {};

    if (action === 'reject' || action === 'rejectA') {
      this.store.updateSubmission({
        ...submission,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: by,
        reason: action === 'reject' ? '冲突裁决：拒绝本次提交' : '冲突裁决：退回后提交者（保留先到版本）',
        staged: null,
      });
      this.store.updateConflict({
        ...conflict,
        status: 'resolved',
        resolvedAt: Date.now(),
        resolution: action,
        resolvedBy: by,
      });
      this.bus.emit(
        EV.CONFLICT_RESOLVED,
        { conflictId, action, submissionId: submission.submissionId },
        [`conflict:${conflictId}`, `sub:${submission.submissionId}`],
        this.actorOf(by),
      );
      return {
        ok: true,
        message: action === 'reject' ? '已拒绝提交，主干未改动' : '已退回后提交者，主干保留先到版本',
      };
    }

    const mine = submission.staged;
    if (mine === null) throw new SubmitError('NO_STAGED', '该冲突没有可用的提交内容');

    let files: Record<string, FileEntry> = { ...headFiles };
    const skipped: string[] = [];

    if (action === 'rejectB') {
      files = { ...mine.files };
    } else {
      // 合并：逐路径尝试行级合并；文本合不了就保留主干并记录
      for (const item of conflict.paths) {
        const mineEntry = mine.files[item.path] ?? null;
        const headEntry = headFiles[item.path] ?? null;
        if (mineEntry === null) {
          delete files[item.path];
          continue;
        }
        if (headEntry === null) {
          files[item.path] = mineEntry;
          continue;
        }
        const mineText = this.tryText(mineEntry.hash);
        const headText = this.tryText(headEntry.hash);
        const baseText = item.base === null ? null : this.tryText(item.base.hash);
        if (mineText === null || headText === null || baseText === null) {
          skipped.push(item.path);
          continue;
        }
        const merged = lineMerge(baseText, mineText, headText);
        if (!merged.ok) {
          skipped.push(item.path);
          continue;
        }
        const buffer = Buffer.from(merged.text, 'utf8');
        files[item.path] = {
          hash: this.cas.put(buffer),
          size: buffer.length,
          mode: headEntry.mode,
        };
      }
    }

    const manifest = sealManifest({
      snapshotId: null,
      parent: head?.snapshotId ?? null,
      author: this.displayName,
      message:
        action === 'rejectB'
          ? `冲突裁决：采用后提交者版本（${conflict.conflictId}）`
          : `冲突裁决：合并（${conflict.conflictId}）`,
      createdAt: Date.now(),
      files,
    });
    const committed = this.commitManifest(manifest, this.actorOf(by), submission.submissionId);
    this.store.updateSubmission({
      ...submission,
      status: 'accepted',
      decidedAt: Date.now(),
      decidedBy: by,
      reason: skipped.length > 0 ? `部分路径未能自动合并，保留主干：${skipped.join('、')}` : null,
      snapshotId: committed.snapshotId,
      staged: null,
    });
    this.store.updateConflict({
      ...conflict,
      status: 'resolved',
      resolvedAt: Date.now(),
      resolution: action,
      resolvedBy: by,
    });
    this.bus.emit(
      EV.CONFLICT_RESOLVED,
      { conflictId, action, submissionId: submission.submissionId, snapshotId: committed.snapshotId, skipped },
      [`conflict:${conflictId}`, `sub:${submission.submissionId}`, `snap:${committed.snapshotId}`],
      this.actorOf(by),
    );
    this.afterCommit(committed);
    return {
      ok: true,
      snapshotId: committed.snapshotId!,
      message:
        skipped.length === 0
          ? `已合并，快照 ${committed.snapshotId}`
          : `已合并（${skipped.length} 个路径保留主干：${skipped.join('、')}）`,
    };
  }

  /* ---------------------------- 收件箱 ---------------------------- */

  inbox(memberId: string, now = Date.now()): InboxSummary {
    const project = this.requireProject();
    const pending = this.store.listSubmissions(this.projectId, 'pending');
    const approvals = pending.filter(
      (s) =>
        s.memberId !== memberId &&
        (s.reviewers.includes(memberId) || this.isApproverFor(project, memberId, s.paths)),
    );
    const conflicts = this.store
      .listConflicts(this.projectId, 'open')
      .filter((c) => c.stewardId === memberId || (c.stewardId === null && project.leaderId === memberId));
    const presence = this.store.listPresence(this.projectId).find((row) => row.memberId === memberId);
    const lastSeen = presence?.lastSeen ?? now - 24 * 60 * 60 * 1000;
    const events = this.store.latestEvents(this.projectId, 200);
    const messages = events.filter(
      (event) =>
        event.type === EV.MESSAGE_POSTED && event.createdAt > lastSeen && event.actor.memberId !== memberId,
    );
    const items = [
      ...approvals.map((s) => ({
        kind: 'submission' as const,
        id: s.submissionId,
        title: `${s.author} 的提交：${s.message}`,
        needsDecision: true,
        createdAt: s.createdAt,
      })),
      ...conflicts.map((c) => ({
        kind: 'conflict' as const,
        id: c.conflictId,
        title: `冲突待裁决：${c.paths.map((p) => p.path).slice(0, 3).join('、')}`,
        needsDecision: true,
        createdAt: c.createdAt,
      })),
      ...messages.slice(-10).map((event) => ({
        kind: 'message' as const,
        id: event.eventId,
        title: String((event.payload as any)?.text ?? '新消息').slice(0, 80),
        needsDecision: false,
        createdAt: event.createdAt,
      })),
    ].sort((a, b) => a.createdAt - b.createdAt);

    const awayForMs = Math.max(0, now - lastSeen);
    const counts = {
      messages: messages.length,
      tasks: 0,
      approvals: approvals.length,
      conflicts: conflicts.length,
    };
    const text = [
      `你离开期间（${formatDuration(awayForMs)}）：`,
      `  消息 ${counts.messages} 条 · 任务 ${counts.tasks} 个 · 审批请求 ${counts.approvals} 个 · 冲突 ${counts.conflicts} 处`,
      `需要你决定：审批 ${counts.approvals} / 冲突 ${counts.conflicts}`,
    ].join('\n');

    return {
      awayForMs,
      counts,
      needDecision: { approvals: counts.approvals, conflicts: conflicts.length },
      items,
      text,
    };
  }

  /* --------------------------- 变更与预览 --------------------------- */

  /**
   * 当前变更清单（含增删行统计），给 team_list_changes 与工作台用。
   *
   * **这里绝对不能调 `tracker.refresh()`**：刷新是「全量扫盘 + 逐文件哈希 + CAS 入库 +
   * 大量数据库写入」，在几千个文件的工作区上要好几秒。而本方法被 `/api/status` 调用，
   * 面板与工作台又会每隔几秒轮询一次状态——一旦在这里刷新，就变成
   * 「轮询 → 全量扫描 → 更慢 → 请求堆积」的雪崩（teamd 单核 100%、HTTP 超时的真凶）。
   *
   * 缓存由 `WorkstateTracker` 的监听器维护（文件变化后防抖刷新一次），这里只读缓存。
   * 真正需要"立刻重扫"的地方（提交、建项目、加入项目）会自己显式 refresh。
   */
  listChanges(limit = Number.POSITIVE_INFINITY): { path: string; status: string; add: number; del: number }[] {
    const base = this.tracker.baseManifest();
    const out: { path: string; status: string; add: number; del: number }[] = [];
    for (const change of this.tracker.changes()) {
      if (out.length >= limit) break;
      const stat = this.diffStatOf(base, change);
      out.push({ path: change.path, status: change.status, add: stat.add, del: stat.del });
    }
    return out;
  }

  /** 变更总数（不建对象、不算 diff），给状态接口显示"共 N 个"。 */
  changeCount(): number {
    return this.tracker.changes().length;
  }

  /** 单条变更的增删行统计（带记忆，避免重复读 CAS）。 */
  private diffStatOf(
    base: Manifest | null,
    change: WorkEntry,
  ): { add: number; del: number } {
    const key = `${change.baseHash ?? '-'}|${change.hash ?? '-'}`;
    const hit = this.diffStatCache.get(key);
    if (hit !== undefined) return hit;
    const before = base?.files[change.path] ?? null;
    const oldText = before === null ? '' : (this.tryText(before.hash) ?? '');
    const newText = change.hash === null ? '' : (this.tryText(change.hash) ?? '');
    const stat = diffStat(oldText, newText);
    if (this.diffStatCache.size > 20_000) this.diffStatCache.clear();
    this.diffStatCache.set(key, stat);
    return stat;
  }

  /** 提交前的差异预览。 */
  preview(path: string): { path: string; status: string; unified: string } {
    const base = this.tracker.baseManifest();
    const head = this.store.latestSnapshot(this.projectId);
    const baseEntry = base?.files[path] ?? head?.files[path] ?? null;
    const change = this.tracker.changes().find((item) => pathKey(item.path) === pathKey(path));
    const oldText = baseEntry === null ? '' : (this.tryText(baseEntry.hash) ?? '');
    const newText = change?.hash == null ? '' : (this.tryText(change.hash) ?? '');
    return {
      path,
      status: change?.status ?? 'unchanged',
      unified: unifiedDiff(oldText, newText),
    };
  }

  /* ---------------------------- 内部实现 ---------------------------- */

  private requireProject(): Project {
    const project = this.store.getProject(this.projectId);
    if (project === null) throw new SubmitError('NO_PROJECT', `项目不存在：${this.projectId}`);
    return project;
  }

  private requirePending(submissionId: string): Submission {
    const submission = this.store.getSubmission(submissionId);
    if (submission === null) throw new SubmitError('NO_SUBMISSION', '提交不存在');
    if (submission.status !== 'pending') throw new SubmitError('ALREADY_DECIDED', '该提交已处理');
    return submission;
  }

  private humanActor(): Actor {
    return { kind: 'human', memberId: this.memberId, agentId: null };
  }

  private actorOf(memberId: string): Actor {
    return { kind: 'human', memberId, agentId: null };
  }

  /** head 为底，叠加本地变更 → 我的清单。 */
  private buildMineManifest(head: Manifest | null, changes: WorkEntry[], message: string): Manifest {
    const files: Record<string, FileEntry> = { ...(head?.files ?? {}) };
    for (const change of changes) {
      if (change.status === 'deleted' || change.hash === null) {
        delete files[change.path];
        continue;
      }
      files[change.path] = { hash: change.hash, size: change.size ?? 0, mode: '100644' };
    }
    return sealManifest({
      snapshotId: null,
      parent: head?.snapshotId ?? null,
      author: this.displayName,
      message,
      createdAt: Date.now(),
      files,
    });
  }

  /** 审批人：提交者指定优先，其次目录策略（取最具体目录）。 */
  private resolveReviewers(project: Project, explicit: string[], paths: string[]): string[] {
    const out = new Set<string>();
    for (const id of explicit) {
      if (id !== this.memberId) out.add(id);
    }
    for (const relPath of paths) {
      const dirs = project.settings.approvalDirs.map((item) => item.path);
      const dir = matchLongestPrefix(dirs, relPath);
      if (dir === null) continue;
      const policy = project.settings.approvalDirs.find((item) => pathKey(item.path) === pathKey(dir));
      if (policy && policy.approverId !== this.memberId) out.add(policy.approverId);
    }
    return Array.from(out);
  }

  /**
   * 审批人只看"提交者指定的审批人 + 目录审批策略"，**与队长无关**。
   * 不选审批人且没有目录策略的提交会直接合入，不会进任何人的待审批列表。
   */
  private isApproverFor(project: Project, memberId: string, paths: string[]): boolean {
    return this.resolveReviewers(project, [], paths).includes(memberId);
  }

  /** 冲突负责人：目录负责人 → 队长。 */
  private stewardFor(project: Project, paths: string[]): string | null {
    const dirs = project.settings.stewards.map((item) => item.path);
    for (const relPath of paths) {
      const dir = matchLongestPrefix(dirs, relPath);
      if (dir === null) continue;
      const policy = project.settings.stewards.find((item) => pathKey(item.path) === pathKey(dir));
      if (policy) return policy.memberId;
    }
    return project.leaderId ?? null;
  }

  private openConflict(input: {
    submissionId: string;
    conflicts: MergeConflict[];
    mine: Manifest;
    base: Manifest | null;
    message: string;
    reviewers: string[];
    paths: string[];
  }): Conflict {
    const now = Date.now();
    const conflictId = this.nextId('c', {
      submissionId: input.submissionId,
      paths: input.conflicts.map((c) => c.path),
      at: now,
    });
    const stewardId = this.stewardFor(
      this.requireProject(),
      input.conflicts.map((c) => c.path),
    );
    const submission: Submission = {
      submissionId: input.submissionId,
      projectId: this.projectId,
      author: this.displayName,
      memberId: this.memberId,
      paths: input.paths,
      message: input.message,
      reviewers: input.reviewers,
      status: 'pending',
      createdAt: now,
      decidedAt: null,
      decidedBy: null,
      reason: '冲突待裁决',
      baseSnapshotId: input.base?.snapshotId ?? null,
      snapshotId: null,
      staged: input.mine,
    };
    const existing = this.store.getSubmission(input.submissionId);
    if (existing === null) this.store.putSubmission(submission);
    else this.store.updateSubmission(submission);

    const conflict: Conflict = {
      conflictId,
      projectId: this.projectId,
      submissionId: input.submissionId,
      paths: input.conflicts,
      stewardId,
      status: 'open',
      createdAt: now,
      resolvedAt: null,
      resolution: null,
      resolvedBy: null,
    };
    this.store.putConflict(conflict);
    this.bus.emit(
      EV.CONFLICT_DETECTED,
      {
        conflictId,
        submissionId: input.submissionId,
        paths: input.conflicts,
        stewardId,
        message: describeConflicts(input.conflicts),
        // 带上暂存清单：事件里带 manifest，同步层才会把「后提交版」的文件内容推到 Hub，
        // 负责人点「看差异」时才拉得到两边内容
        mine: input.mine,
        // 让别的机器也能重建提交与冲突记录，并具备裁决所需的内容
        submission: {
          submissionId: submission.submissionId,
          author: submission.author,
          memberId: submission.memberId,
          paths: submission.paths,
          message: submission.message,
          reviewers: submission.reviewers,
          createdAt: submission.createdAt,
          baseSnapshotId: submission.baseSnapshotId,
        },
        mine: input.mine,
      },
      [
        `conflict:${conflictId}`,
        `sub:${input.submissionId}`,
        ...uniqueConflictPaths(input.conflicts).map((relPath) => `file:${relPath}`),
      ],
      this.humanActor(),
    );
    return conflict;
  }

  private commitManifest(manifest: Manifest, actor: Actor, submissionId: string): Manifest {
    const sealed = sealManifest(manifest);
    const manifestHash = this.cas.putManifest(sealed);
    this.store.putSnapshot(this.projectId, sealed);
    this.bus.emit(
      EV.SNAPSHOT_CREATED,
      {
        snapshotId: sealed.snapshotId,
        manifestHash,
        parent: sealed.parent,
        author: sealed.author,
        message: sealed.message,
        files: Object.keys(sealed.files).length,
        submissionId,
      },
      [`snap:${sealed.snapshotId}`, `sub:${submissionId}`],
      actor,
    );
    this.log.info('snapshot created', { snapshotId: sealed.snapshotId, submissionId });
    return sealed;
  }

  /**
   * 提交成功后：先把新快照里本机缺失/未修改的文件同步出来，再决定基线是否推进。
   * 如果本地还有未提交的修改（或删除），基线保持旧值，后续提交仍走三方合并/冲突，
   * 不能因为一次审批就把本地改动变成"相对新基线"的改动而绕过冲突检测。
   */
  private afterCommit(manifest: Manifest): void {
    try {
      this.materialize?.();
    } catch (error) {
      this.log.warn('提交后落地新文件失败', { error: (error as Error).message });
    }
    try {
      const changes = this.tracker.refresh();
      if (changes.length === 0) {
        this.tracker.setBase(manifest);
      } else {
        this.log.info('提交已入主干，但本地还有未提交修改；基线保持旧值', { changes: changes.length });
      }
    } catch (error) {
      this.log.warn('提交后重扫失败', { error: (error as Error).message });
    }
  }

  private tryText(hash: string): string | null {
    try {
      const buffer = this.cas.get(hash);
      if (buffer.includes(0)) return null;
      return buffer.toString('utf8');
    } catch {
      return null;
    }
  }

  private nextId(prefix: string, seed: unknown): string {
    return `${prefix}_${sha256Hex(canonicalJson({ ...(seed as object), project: this.projectId })).slice(0, 16)}`;
  }
}

export function formatDuration(ms: number): string {
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${Math.max(1, minutes)} 分钟`;
}
