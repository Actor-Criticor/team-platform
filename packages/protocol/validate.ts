/**
 * 事件校验：手写，零依赖。网关、存储、同步三处都要过一遍。
 */
import { isKnownEventType, isSoftEventType } from './events.ts';
import type { TeamEvent } from './types.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const ORIGIN_RE = /^node_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_RE = /^p_[A-Za-z0-9_-]{4,40}$/;

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

export function validateEvent(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['事件必须是对象'] };
  }
  const e = input as Record<string, unknown>;

  if (typeof e.eventId !== 'string' || !HEX64.test(e.eventId)) {
    errors.push('eventId 必须是 64 位小写十六进制');
  }
  if (typeof e.projectId !== 'string' || !PROJECT_RE.test(e.projectId)) {
    errors.push('projectId 格式非法');
  }
  if (typeof e.origin !== 'string' || !ORIGIN_RE.test(e.origin)) {
    errors.push('origin 必须是 node_ 前缀的节点 id');
  }
  if (typeof e.type !== 'string' || e.type === '') {
    errors.push('type 不能为空');
  } else if (!isKnownEventType(e.type)) {
    errors.push(`未知事件类型：${e.type}`);
  } else if (isSoftEventType(e.type)) {
    errors.push('presence.changed 是软状态，不进入永久日志');
  }
  if (typeof e.lamport !== 'number' || !Number.isInteger(e.lamport) || e.lamport < 1) {
    errors.push('lamport 必须是 >= 1 的整数');
  }
  if (typeof e.createdAt !== 'number' || !Number.isFinite(e.createdAt)) {
    errors.push('createdAt 必须是数字');
  }
  if (!Array.isArray(e.refs) || e.refs.some((ref) => typeof ref !== 'string')) {
    errors.push('refs 必须是字符串数组');
  }
  if (e.prevHash !== null && (typeof e.prevHash !== 'string' || !HEX64.test(e.prevHash))) {
    errors.push('prevHash 必须是 null 或 64 位十六进制');
  }
  if (!validateActor(e.actor)) errors.push('actor 形状非法');
  if (!('payload' in e)) errors.push('payload 字段缺失');

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function validateActor(input: unknown): boolean {
  if (input === null || typeof input !== 'object') return false;
  const a = input as Record<string, unknown>;
  if (a.kind !== 'human' && a.kind !== 'agent' && a.kind !== 'system') return false;
  if (a.kind === 'system') {
    return a.memberId === null && a.agentId === null;
  }
  if (typeof a.memberId !== 'string' || !/^m_[A-Za-z0-9_-]{4,40}$/.test(a.memberId)) return false;
  if (a.kind === 'agent') {
    return typeof a.agentId === 'string' && /^a_[A-Za-z0-9_-]{4,40}$/.test(a.agentId);
  }
  return a.agentId === null;
}

/** 事件指纹：写入前重算，防止 payload 与 eventId 不一致。 */
export function eventBodyOf(e: TeamEvent): Record<string, unknown> {
  return {
    projectId: e.projectId,
    lamport: e.lamport,
    origin: e.origin,
    type: e.type,
    actor: e.actor,
    payload: e.payload,
    refs: e.refs,
    createdAt: e.createdAt,
    prevHash: e.prevHash,
  };
}

/** 引用是否可追溯：必须带前缀与冒号。 */
export function validateRefs(refs: unknown): boolean {
  if (!Array.isArray(refs)) return false;
  return refs.every((ref) => typeof ref === 'string' && /^[a-z]+:[^\s]+$/.test(ref));
}

/** 台账条目校验：无引用的结论不得进入台账。 */
export function validateLedgerRefs(refs: unknown): { ok: boolean; reason?: string } {
  if (!Array.isArray(refs) || refs.length === 0) {
    return { ok: false, reason: '台账条目必须带引用（快照号/任务号/文件路径）' };
  }
  if (!validateRefs(refs)) return { ok: false, reason: '引用格式必须是 kind:value' };
  return { ok: true };
}
