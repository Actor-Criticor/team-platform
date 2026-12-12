/**
 * 模块 / 存储 / 仓库 / 同步 接口契约。施工方不得擅自改动。
 */
import type {
  Actor,
  Conflict,
  ConflictResolution,
  InboxSummary,
  LedgerEntry,
  LedgerKind,
  Manifest,
  Member,
  PresenceRow,
  PresenceState,
  Project,
  ProjectSettings,
  RunRecord,
  Submission,
  SubmissionStatus,
  TeamConfig,
  TeamEvent,
  ToolDef,
  WorkEntry,
  ConnectionState,
} from './types.ts';

/** 结构化日志统一形状（JSON 行，含 ts/level/module/msg）。 */
export type Logger = {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(module: string): Logger;
};

/** 内容寻址存储。 */
export type CAS = {
  put(data: Buffer | string): string;
  putFile(absPath: string): { hash: string; size: number };
  has(hash: string): boolean;
  get(hash: string): Buffer;
  size(hash: string): number | null;
  path(hash: string): string;
  /** 清单也按内容寻址存放，便于通过 blob 通道传给别人 */
  putManifest(manifest: Manifest): string;
  getManifest(hash: string): Manifest | null;
};

/** 事件总线：产生本地事件（写日志 + 入 outbox + 广播）。 */
export type EventBus = {
  emit(type: string, payload: unknown, refs?: string[], actor?: Actor | null): TeamEvent;
  on(listener: (event: TeamEvent) => void): () => void;
  listeners(): number;
};

/** 工具注册表：MCP / HTTP 共用。 */
export type ToolRegistry = {
  register(tool: ToolDef): void;
  list(): ToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  has(name: string): boolean;
};

export type IdentityRow = {
  nodeId: string;
  memberId: string;
  publicKey: string;
  privateKey: string;
  createdAt: number;
};

/** 存储契约（SQLite 实现见 core/store.ts）。 */
export type Store = {
  appendEvent(e: TeamEvent): void; // 幂等：eventId 已存在则忽略
  eventsSince(projectId: string, lamport: number, limit: number): TeamEvent[];
  maxLamport(projectId: string): number;
  latestEvents(projectId: string, limit: number): TeamEvent[];
  eventCount(projectId: string): number;

  putSnapshot(projectId: string, m: Manifest): void;
  getSnapshot(projectId: string, snapshotId: string): Manifest | null;
  latestSnapshot(projectId: string): Manifest | null;
  listSnapshots(projectId: string, limit: number): Manifest[];

  getWorkstate(projectId: string): WorkEntry[];
  upsertWorkEntry(projectId: string, entry: WorkEntry): void;
  deleteWorkEntry(projectId: string, path: string): void;
  clearWorkstate(projectId: string): void;

  putSubmission(s: Submission): void;
  updateSubmission(s: Submission): void;
  getSubmission(submissionId: string): Submission | null;
  listSubmissions(projectId: string, status?: SubmissionStatus): Submission[];

  putConflict(c: Conflict): void;
  getConflict(conflictId: string): Conflict | null;
  listConflicts(projectId: string, status?: 'open' | 'resolved'): Conflict[];

  appendLedger(entry: LedgerEntry): void;
  listLedger(projectId: string, limit?: number): LedgerEntry[];

  putProject(p: Project): void;
  getProject(projectId: string): Project | null;
  listProjects(): Project[];
  updateProjectSettings(projectId: string, settings: ProjectSettings): void;

  putMember(m: Member): void;
  getMember(projectId: string, memberId: string): Member | null;
  listMembers(projectId: string): Member[];
  renameMember(projectId: string, memberId: string, displayName: string): void;
  setMemberStatus(projectId: string, memberId: string, status: Member['status']): void;

  getIdentity(): IdentityRow | null;
  setIdentity(identity: IdentityRow): void;

  getCursor(projectId: string): number;
  setCursor(projectId: string, lamport: number): void;

  putRun(run: RunRecord): void;
  listRuns(projectId: string, limit: number): RunRecord[];

  setPresence(row: PresenceRow): void;
  listPresence(projectId: string): PresenceRow[];

  enqueueOutbox(eventId: string): void;
  listOutbox(limit: number): string[];
  markOutboxSent(eventIds: string[]): void;
  outboxCount(): number;

  close(): void;
};

export type ModuleContext = {
  store: Store;
  cas: CAS;
  bus: EventBus; // emit(type, payload, refs)
  tools: ToolRegistry; // register(toolDef)
  config: TeamConfig;
  log: Logger;
};

export type Module = {
  name: string;
  onStart(ctx: ModuleContext): Promise<void>;
  onStop(): Promise<void>;
  // 声明本模块产生的事件类型前缀，核心只存储不解释
  eventPrefixes: string[];
};

/** 同步传输通道（Hub 客户端实现）。 */
export type SyncTransport = {
  pushEvents(events: TeamEvent[]): Promise<{ accepted: number }>;
  pullEvents(projectId: string, sinceLamport: number, limit: number): Promise<TeamEvent[]>;
  putBlob(hash: string, data: Buffer): Promise<void>;
  getBlob(hash: string): Promise<Buffer | null>;
  hasBlobs(hashes: string[]): Promise<string[]>;
  publishPresence(row: PresenceRow): Promise<void>;
};

/** 冲突处理动作的人可读说明，供 UI 直接渲染。 */
export const CONFLICT_ACTION_LABELS: Record<ConflictResolution, string> = {
  merged: '合并（两边改动都保留）',
  rejectA: '打回后提交者（主干保留先到版本）',
  rejectB: '采用后提交者版本（覆盖主干）',
  reject: '拒绝本次提交（主干不动）',
};

/** 未读摘要的最小展示契约（模板生成，非模型生成）。 */
export type InboxBuilder = (input: {
  projectId: string;
  memberId: string;
  presence: { state: PresenceState; connection: ConnectionState; lastSeen: number };
  now: number;
}) => InboxSummary;

export type ApprovalDecision = {
  submissionId: string;
  decidedBy: string;
  reason: string | null;
  action: 'approve' | 'reject';
};

export type LedgerAppendInput = {
  projectId: string;
  kind: LedgerKind;
  body: string;
  refs: string[];
  author: string;
  supersedes?: string | null;
};
