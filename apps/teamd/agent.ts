/**
 * AI 专用通道（固定动作），**唯一**允许 AI 调用的写入口。
 *
 * 设计目的（收紧接口）：
 *  - AI 只能 POST /api/agent，body = { action, ...参数 }，action 是固定枚举；
 *  - 每个 action 的参数都在 `validate.ts` 里白名单校验，多余字段直接拒绝；
 *  - AI 拿不到任意 HTTP 路由（工具层只封装这个通道），避免"随便拼个请求就能改状态"。
 *
 * @module teamd/agent
 */
import { SubmitError } from '../../packages/core/submit.ts';
import type { HttpDeps } from './http-types.ts';
import {
  buildConflictPreview,
  buildStatus,
  cancelRequest,
  computeJobsView,
  decideCompute,
  delegateConflict,
  ensureStagedContent,
  inboxView,
  ledgerAppend,
  listChangesView,
  pullRepo,
  remindSubmission,
  requestCompute,
  resolveConflictBy,
  revokeLease,
  submitChanges,
} from './services.ts';
import { ValidationError, requireInt, requireKnownKeys, requireString } from './validate.ts';

/** AI 可调用的固定动作（新增动作必须同时改这里、工具层与测试）。 */
export const AGENT_ACTIONS = [
  'status',
  'list_changes',
  'inbox',
  'submit',
  'pull',
  'remind',
  'ledger_append',
  'compute_request',
  'compute_decide',
  'compute_jobs',
  'conflict_preview',
  'conflict_delegate',
  'conflict_resolve',
] as const;

export type AgentAction = (typeof AGENT_ACTIONS)[number];

export type AgentResponse = { status: number; body: Record<string, unknown> };

const ALLOWED_PARAMS: Record<AgentAction, readonly string[]> = {
  status: [],
  list_changes: ['limit'],
  inbox: [],
  submit: ['message', 'paths', 'reviewers'],
  pull: [],
  remind: ['submissionId'],
  ledger_append: ['kind', 'body', 'refs', 'supersedes'],
  compute_request: ['cpu', 'memoryMb', 'purpose', 'to'],
  compute_decide: ['requestId', 'accept', 'minutes'],
  compute_jobs: [],
  conflict_preview: ['conflictId'],
  conflict_delegate: ['conflictId'],
  conflict_resolve: ['conflictId', 'action'],
};

function isAgentAction(value: string): value is AgentAction {
  return (AGENT_ACTIONS as readonly string[]).includes(value);
}

/**
 * 处理一次 AI 请求。
 * @param rawBody 请求体：{ action, ...params }
 */
export async function handleAgentRequest(deps: HttpDeps, rawBody: unknown): Promise<AgentResponse> {
  try {
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new ValidationError('BAD_INPUT', '请求体必须是对象');
    }
    const body = rawBody as Record<string, unknown>;
    const actionText = requireString(body.action, 'action', { max: 64 });
    if (!isAgentAction(actionText)) {
      throw new ValidationError('BAD_ACTION', `未知动作：${actionText}（允许：${AGENT_ACTIONS.join(', ')}）`);
    }
    const action = actionText;
    // 参数白名单：先摘掉 action 本身，再多一个字段都拒绝（避免 AI 往业务层塞私货）
    const rest: Record<string, unknown> = { ...body };
    delete rest.action;
    const params = requireKnownKeys(rest, [...ALLOWED_PARAMS[action]], 'action 参数');

    switch (action) {
      case 'status':
        return { status: 200, body: buildStatus(deps) };
      case 'list_changes': {
        const limit = requireInt(params.limit, 'limit', {
          min: 1,
          max: 1000,
          optional: true,
          fallback: 200,
        });
        return { status: 200, body: listChangesView(deps, limit) };
      }
      case 'inbox':
        return { status: 200, body: inboxView(deps) };
      case 'submit': {
        const outcome = submitChanges(deps, params);
        return { status: outcome.ok === false ? 409 : 200, body: outcome };
      }
      case 'pull': {
        const outcome = await pullRepo(deps);
        return { status: 200, body: outcome };
      }
      case 'remind': {
        const submissionId = requireString(params.submissionId, 'submissionId', { max: 128 });
        return { status: 200, body: remindSubmission(deps, submissionId) };
      }
      case 'ledger_append':
        return { status: 200, body: ledgerAppend(deps, params) };
      case 'compute_request':
        return { status: 200, body: requestCompute(deps, params) };
      case 'compute_decide':
        return { status: 200, body: decideCompute(deps, params) };
      case 'compute_jobs':
        return { status: 200, body: computeJobsView(deps) };
      case 'conflict_preview': {
        const conflictId = requireString(params.conflictId, 'conflictId', { max: 128 });
        const conflict = deps.store.getConflict(conflictId);
        if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
        try {
          await ensureStagedContent(deps, conflict.submissionId);
        } catch {
          // 拉不到内容也允许预览（只是后提交版为空）
        }
        return { status: 200, body: { ok: true, ...buildConflictPreview(deps, conflictId) } };
      }
      case 'conflict_delegate': {
        const conflictId = requireString(params.conflictId, 'conflictId', { max: 128 });
        return { status: 200, body: delegateConflict(deps, conflictId) };
      }
      case 'conflict_resolve': {
        const conflictId = requireString(params.conflictId, 'conflictId', { max: 128 });
        const actionValue = params.action;
        const outcome = await resolveConflictBy(deps, conflictId, actionValue);
        return { status: outcome.ok === false ? 409 : 200, body: outcome };
      }
      default:
        throw new ValidationError('BAD_ACTION', '未知动作');
    }
  } catch (error) {
    if (error instanceof ValidationError) {
      return { status: 400, body: { ok: false, code: error.code, error: error.message } };
    }
    if (error instanceof SubmitError) {
      return { status: 400, body: { ok: false, code: error.code, error: error.message } };
    }
    return { status: 500, body: { ok: false, error: (error as Error).message } };
  }
}
