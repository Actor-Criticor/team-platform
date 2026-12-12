/**
 * 事件类型常量。用 `as const` 对象，不用 enum（类型擦除不支持）。
 */
export const EV = {
  MEMBER_JOINED: 'member.joined',
  MEMBER_LEFT: 'member.left',
  MEMBER_REMOVED: 'member.removed',
  MEMBER_RENAMED: 'member.renamed',
  LEADER_TRANSFERRED: 'leader.transferred',
  STEWARD_SET: 'dir.steward.set',
  SNAPSHOT_CREATED: 'snapshot.created',
  SUBMIT_REQUESTED: 'submit.requested',
  SUBMIT_ACCEPTED: 'submit.accepted',
  SUBMIT_REJECTED: 'submit.rejected',
  CONFLICT_DETECTED: 'conflict.detected',
  CONFLICT_RESOLVED: 'conflict.resolved',
  MESSAGE_POSTED: 'message.posted',
  LEDGER_APPENDED: 'ledger.appended',
  RUN_COMPLETED: 'run.completed',
  PRESENCE_CHANGED: 'presence.changed', // 软状态，不写日志
  PROJECT_SETTINGS_CHANGED: 'project.settings.changed',
  // 算力（可选模块）
  COMPUTE_STATE_CHANGED: 'compute.state.changed',
  COMPUTE_PROBE_SENT: 'compute.probe.sent',
  COMPUTE_PROBE_ANSWERED: 'compute.probe.answered',
  COMPUTE_LEASE_GRANTED: 'compute.lease.granted',
  COMPUTE_LEASE_REVOKED: 'compute.lease.revoked',
  COMPUTE_JOB_FINISHED: 'compute.job.finished',
} as const;

export type EventTypeName = (typeof EV)[keyof typeof EV];

/** 核心内置事件全集。 */
export const CORE_EVENT_TYPES: readonly string[] = [
  EV.MEMBER_JOINED,
  EV.MEMBER_LEFT,
  EV.MEMBER_REMOVED,
  EV.MEMBER_RENAMED,
  EV.LEADER_TRANSFERRED,
  EV.STEWARD_SET,
  EV.SNAPSHOT_CREATED,
  EV.SUBMIT_REQUESTED,
  EV.SUBMIT_ACCEPTED,
  EV.SUBMIT_REJECTED,
  EV.CONFLICT_DETECTED,
  EV.CONFLICT_RESOLVED,
  EV.MESSAGE_POSTED,
  EV.LEDGER_APPENDED,
  EV.RUN_COMPLETED,
  EV.PRESENCE_CHANGED,
  EV.PROJECT_SETTINGS_CHANGED,
];

export const COMPUTE_EVENT_TYPES: readonly string[] = [
  EV.COMPUTE_STATE_CHANGED,
  EV.COMPUTE_PROBE_SENT,
  EV.COMPUTE_PROBE_ANSWERED,
  EV.COMPUTE_LEASE_GRANTED,
  EV.COMPUTE_LEASE_REVOKED,
  EV.COMPUTE_JOB_FINISHED,
];

/** 算力事件前缀：核心只存储不解释。 */
export const COMPUTE_PREFIX = 'compute.';

export function isComputeEventType(type: string): boolean {
  return String(type).startsWith(COMPUTE_PREFIX);
}

/** 软状态事件：不进入永久日志（在场状态靠心跳传播）。 */
export function isSoftEventType(type: string): boolean {
  return type === EV.PRESENCE_CHANGED;
}

export function isKnownEventType(type: string): boolean {
  return CORE_EVENT_TYPES.includes(type) || isComputeEventType(type);
}

/** 频道限定：message.posted 必须带频道。 */
export const CHANNELS = ['human', 'agents', 'pool'] as const;
export type ChannelName = (typeof CHANNELS)[number];

/** 台账条目类型（与 LedgerKind 对齐）。 */
export const LEDGER_KINDS = [
  'assumption',
  'symbol',
  'param',
  'result',
  'decision',
  'pending',
  'blocker',
] as const;

/** 引用前缀规范：snap / file / run / task / ledger。 */
export const REF_PREFIXES = ['snap', 'file', 'run', 'task', 'ledger', 'sub', 'conflict'] as const;
