/**
 * 核心数据结构。本文件是契约，施工方不得擅自改动。
 */

export type ActorKind = 'human' | 'agent' | 'system';

export type Actor = {
  kind: ActorKind;
  memberId: string | null; // system 时为 null
  agentId: string | null; // kind !== 'agent' 时为 null
};

export type TeamEvent = {
  eventId: string; // sha256(规范化 body)
  projectId: string;
  lamport: number;
  origin: string; // 节点 id
  type: string; // 见 events.ts
  actor: Actor;
  payload: unknown;
  refs: string[]; // ["snap:12", "file:code/a.py", "run:r_1"]
  createdAt: number; // 物理毫秒，仅展示
  prevHash: string | null;
};

export type FileEntry = { hash: string; size: number; mode: string };

export type Manifest = {
  snapshotId: string | null;
  parent: string | null;
  author: string;
  message: string;
  createdAt: number;
  files: Record<string, FileEntry>; // 路径 -> 内容
};

export type MergeConflict = {
  path: string;
  base: FileEntry | null;
  head: FileEntry | null;
  mine: FileEntry | null;
};

export type MergeResult =
  | { ok: true; manifest: Manifest; autoMerged: string[] }
  | { ok: false; conflicts: MergeConflict[] };

/* ------------------------------------------------------------------ */
/* 项目与成员                                                          */
/* ------------------------------------------------------------------ */

export type ProjectSettings = {
  /** 目录级强制审批：目录 → 审批人 memberId */
  approvalDirs: { path: string; approverId: string }[];
  /** 目录负责人：目录 → 负责人 memberId */
  stewards: { path: string; memberId: string }[];
  /** 主干聚合间隔（毫秒），仅用于提示，不阻塞提交 */
  snapshotIntervalMs: number;
  /** L2 公开预览开关 */
  previewEnabled: boolean;
};

export type Project = {
  projectId: string;
  name: string;
  createdAt: number;
  leaderId: string;
  inviteSecret: string;
  hubUrls: string[];
  settings: ProjectSettings;
};

export type MemberRole = 'leader' | 'member';
export type MemberStatus = 'active' | 'left' | 'removed';

export type Member = {
  projectId: string;
  memberId: string;
  displayName: string;
  role: MemberRole;
  deviceName: string;
  publicKey: string;
  joinedAt: number;
  leftAt: number | null;
  status: MemberStatus;
};

/* ------------------------------------------------------------------ */
/* 工作副本 / 提交 / 冲突                                              */
/* ------------------------------------------------------------------ */

export type ChangeStatus = 'added' | 'modified' | 'deleted';

export type WorkEntry = {
  path: string;
  hash: string | null;
  size: number | null;
  baseHash: string | null;
  baseSize: number | null;
  status: ChangeStatus;
  changedAt: number;
};

export type SubmissionStatus = 'pending' | 'accepted' | 'rejected';

export type Submission = {
  submissionId: string;
  projectId: string;
  author: string;
  memberId: string;
  paths: string[];
  message: string;
  reviewers: string[];
  status: SubmissionStatus;
  createdAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
  reason: string | null;
  baseSnapshotId: string | null;
  snapshotId: string | null;
  /** 待审批时暂存的目标清单；批准后必须重新做三方校验 */
  staged: Manifest | null;
};

export type ConflictStatus = 'open' | 'resolved';
export type ConflictResolution = 'merged' | 'rejectA' | 'rejectB' | 'reject';

export type Conflict = {
  conflictId: string;
  projectId: string;
  submissionId: string;
  paths: MergeConflict[];
  stewardId: string | null;
  status: ConflictStatus;
  createdAt: number;
  resolvedAt: number | null;
  resolution: ConflictResolution | null;
  resolvedBy: string | null;
};

/* ------------------------------------------------------------------ */
/* 台账 / 运行记录 / 在场                                              */
/* ------------------------------------------------------------------ */

export type LedgerKind = 'assumption' | 'symbol' | 'param' | 'result' | 'decision' | 'pending' | 'blocker';

export type LedgerEntry = {
  entryId: string;
  projectId: string;
  kind: LedgerKind;
  body: string;
  refs: string[];
  author: string;
  createdAt: number;
  supersedes: string | null;
};

export type RunRecord = {
  runId: string;
  projectId: string;
  command: string;
  codeFingerprint: string;
  snapshotId: string | null;
  env: {
    runtime: string;
    packages: string;
    seed: string | null;
  };
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  outputHash: string | null;
  artifacts: string[];
};

export type PresenceState = 'away' | 'present' | 'busy';
export type ConnectionState = 'connected' | 'disconnected';

export type PresenceRow = {
  memberId: string;
  projectId: string;
  state: PresenceState;
  connection: ConnectionState;
  lastSeen: number;
};

/* ------------------------------------------------------------------ */
/* 配置 / 工具 / 收件箱                                                */
/* ------------------------------------------------------------------ */

export type TeamConfig = {
  nodeId: string;
  projectId: string;
  memberId: string;
  displayName: string;
  port: number;
  hubUrl: string;
  dataDir: string;
  workspaceDir: string;
  /** 设备级算力开关：只影响这台机器是否有 Executor */
  computeEnabled: boolean;
};

export type ToolJsonSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

export type InboxItem = {
  kind: 'submission' | 'conflict' | 'message' | 'task' | 'ledger';
  id: string;
  title: string;
  needsDecision: boolean;
  createdAt: number;
};

export type InboxSummary = {
  awayForMs: number;
  counts: {
    messages: number;
    tasks: number;
    approvals: number;
    conflicts: number;
  };
  needDecision: {
    approvals: number;
    conflicts: number;
  };
  items: InboxItem[];
  text: string;
};

/* ------------------------------------------------------------------ */
/* 邀请包                                                              */
/* ------------------------------------------------------------------ */

export type InvitePackage = {
  projectName: string;
  projectId: string;
  secret: string;
  hubUrls: string[];
};
