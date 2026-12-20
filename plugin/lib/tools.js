/**
 * 团队工具（原生 DSH 工具，不是 MCP）。
 *
 * 解耦约定（重要）：
 *  - 工具层**只允许**调用一个固定入口：`POST /api/agent`
 *  - 动作（action）是固定枚举，参数在 teamd 侧按白名单校验
 *  - 这里不做业务判断，只做「参数形状本地拦截 + 把结果转成文本」
 *
 * 为什么不再用 MCP：
 *  - MCP server 在 profile 里一注册就是**全局**的，所有会话都会多出一堆工具；
 *    原生工具注册在 `agent.ctx` 作用域上，只对该会话可见。
 *
 * @module team-platform-plugin/tools
 */
import { requestJson } from './util.js';

/** 工具名统一前缀，避免和内置工具撞名。 */
const NS = 'team';

/** 把任意 JSON 值渲染成模型可读的文本块。 */
function renderJson(_args, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
  return [{ type: 'text', text }];
}

/**
 * 构造一个工具定义。
 * `output.schema` 用注解型空 schema：表示"任意 JSON"，由 render 负责成文。
 */
function defineTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: renderJson },
    async execute(args) {
      return spec.run(args ?? {});
    },
  };
}

/**
 * 创建一整套团队工具，全部绑定到某个 teamd endpoint。
 * @param {{endpoint: string, timeoutMs?: number}} options
 * @returns {Array<object>} 可直接 `agent.ctx.tools.register()` 的定义
 */
export function createTeamTools(options) {
  const endpoint = options.endpoint;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 20_000);

  /**
   * 唯一出口：固定动作通道。
   * @param {string} action AGENT_ACTIONS 里的动作
   * @param {object} [params] 白名单参数
   */
  async function agent(action, params = {}) {
    const result = await requestJson(endpoint, '/api/agent', {
      method: 'POST',
      body: { action, ...params },
      timeoutMs,
    });
    if (result === null) throw new Error('teamd 无响应或请求超时');
    if (result.ok === false) throw new Error(String(result.error ?? '操作失败'));
    return result;
  }

  return [
    defineTool({
      name: `${NS}_status`,
      description:
        '查看当前协作状态：项目名、基线快照、未提交变更数、待审批、冲突、未读、同步与算力状态。做任何协作动作前先看这个。',
      async run() {
        return agent('status');
      },
    }),

    defineTool({
      name: `${NS}_list_changes`,
      description: '列出工作副本里尚未提交的变更（路径、状态、增删行）。提交前先看这个确认改了什么。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多列多少条（默认 200）' } },
        additionalProperties: false,
      },
      async run(args) {
        const limit = Number(args.limit);
        return agent('list_changes', Number.isFinite(limit) && limit > 0 ? { limit } : {});
      },
    }),

    defineTool({
      name: `${NS}_inbox`,
      description: '查看离开期间积压的待办摘要：消息、审批请求、冲突数量，以及等你处理的算力征集（compute.requests）。',
      async run() {
        return agent('inbox');
      },
    }),

    defineTool({
      name: `${NS}_submit`,
      description:
        '把工作副本里的改动提交到主干。可选 paths 只提交部分文件；reviewers 指定一个审批人（不填则直接合入）。冲突会自动上报负责人，主干不会半合入。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '提交说明，一句话讲清改了什么' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: '要提交的相对路径列表；不填表示提交全部变更',
          },
          reviewers: {
            type: 'array',
            items: { type: 'string' },
            description: '审批人（memberId 或显示名，只支持一个）',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      async run(args) {
        const message = String(args.message ?? '').trim();
        if (message === '') throw new Error('提交说明不能为空');
        const params = { message };
        if (Array.isArray(args.paths) && args.paths.length > 0) {
          params.paths = args.paths.map((item) => String(item));
        }
        if (Array.isArray(args.reviewers) && args.reviewers.length > 0) {
          params.reviewers = args.reviewers.slice(0, 1).map((item) => String(item));
        }
        return agent('submit', params);
      },
    }),

    defineTool({
      name: `${NS}_pull`,
      description: '把队友已经合入主干的内容同步到本机工作副本（只补缺失文件，不覆盖本地改动）。',
      async run() {
        return agent('pull');
      },
    }),

    defineTool({
      name: `${NS}_ledger_append`,
      description:
        '追加一条团队台账（关键假设/符号/参数/结论/决策）。refs 里用 file:/snap:/run: 引用具体证据。',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['assumption', 'symbol', 'param', 'result', 'decision', 'pending', 'blocker'],
          },
          body: { type: 'string', description: '结论正文，一句话说清' },
          refs: {
            type: 'array',
            items: { type: 'string' },
            description: '引用列表，例如 ["file:src/main.py", "snap:s_xxx"]',
          },
        },
        required: ['kind', 'body', 'refs'],
        additionalProperties: false,
      },
      async run(args) {
        return agent('ledger_append', {
          kind: args.kind,
          body: args.body,
          refs: args.refs,
        });
      },
    }),

    defineTool({
      name: `${NS}_remind`,
      description: '提醒审批人处理某条提交。只提醒，**不会自动通过**审批。',
      parameters: {
        type: 'object',
        properties: { submissionId: { type: 'string', description: '提交 id（sub_ 前缀）' } },
        required: ['submissionId'],
        additionalProperties: false,
      },
      async run(args) {
        const submissionId = String(args.submissionId ?? '').trim();
        if (submissionId === '') throw new Error('submissionId 不能为空');
        return agent('remind', { submissionId });
      },
    }),

    defineTool({
      name: `${NS}_compute_request`,
      description:
        '向队友征集算力（本机算力不够时用）。你负责填清需要多少核/多少内存和用途；对方的人会收到消息决定借不借、借多久。目标留空表示广播全队。',
      parameters: {
        type: 'object',
        properties: {
          cpu: { type: 'number', description: '需要的 CPU 核数（按任务实际需要填，不要虚报）' },
          memoryMb: { type: 'number', description: '需要的内存（MB）' },
          purpose: { type: 'string', description: '用途，一句话，对方据此判断' },
          to: { type: 'string', description: '目标成员 memberId；留空=全队广播' },
        },
        required: ['cpu', 'memoryMb', 'purpose'],
        additionalProperties: false,
      },
      async run(args) {
        const cpu = Number(args.cpu);
        const memoryMb = Number(args.memoryMb);
        if (!Number.isFinite(cpu) || cpu <= 0) throw new Error('cpu 必须是正数');
        if (!Number.isFinite(memoryMb) || memoryMb <= 0) throw new Error('memoryMb 必须是正数');
        const purpose = String(args.purpose ?? '').trim();
        if (purpose === '') throw new Error('purpose 不能为空');
        const params = { cpu, memoryMb, purpose };
        if (typeof args.to === 'string' && args.to.trim() !== '') params.to = args.to.trim();
        return agent('compute_request', params);
      },
    }),

    defineTool({
      name: `${NS}_compute_decide`,
      description:
        '处理队友发来的算力征集：同意（accept=true，必须给 minutes 借出时长）或拒绝（accept=false）。**必须先让主人明确决定借不借、借多久**，不能替主人自动同意；收到征集通知或 team_inbox.compute 有 pending 时，把请求内容告诉主人并询问。',
      parameters: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: '算力征集 id（cr_ 前缀）' },
          accept: { type: 'boolean', description: 'true=同意借出，false=拒绝' },
          minutes: { type: 'number', description: '借出时长（分钟，1–1440）；accept=true 时必填' },
        },
        required: ['requestId', 'accept'],
        additionalProperties: false,
      },
      async run(args) {
        const requestId = String(args.requestId ?? '').trim();
        if (requestId === '') throw new Error('requestId 不能为空');
        if (typeof args.accept !== 'boolean') throw new Error('accept 必须是 true 或 false');
        const params = { requestId, accept: args.accept };
        if (args.accept === true) {
          const minutes = Number(args.minutes);
          if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('同意借出必须填写 minutes（分钟）');
          params.minutes = minutes;
        } else if (args.minutes !== undefined) {
          params.minutes = Number(args.minutes);
        }
        return agent('compute_decide', params);
      },
    }),

    defineTool({
      name: `${NS}_conflict_preview`,
      description:
        '查看某个提交冲突的双方内容（先提交版 earlier / 后提交版 later / 共同基线 base）。负责人让你合并冲突时先调它。',
      parameters: {
        type: 'object',
        properties: { conflictId: { type: 'string', description: '冲突 id（c_ 前缀）' } },
        required: ['conflictId'],
        additionalProperties: false,
      },
      async run(args) {
        const conflictId = String(args.conflictId ?? '').trim();
        if (conflictId === '') throw new Error('conflictId 不能为空');
        return agent('conflict_preview', { conflictId });
      },
    }),

    defineTool({
      name: `${NS}_conflict_resolve`,
      description:
        '把冲突标记为已解决。合并完成并通过 team_submit 提交后调用 action="merged"；若要放弃某一方，可用 rejectA（退回后提交者）/ rejectB（采用后提交版）/ reject。',
      parameters: {
        type: 'object',
        properties: {
          conflictId: { type: 'string', description: '冲突 id（c_ 前缀）' },
          action: {
            type: 'string',
            enum: ['merged', 'rejectA', 'rejectB', 'reject'],
            description: 'merged=已合并；rejectA=退回后提交者；rejectB=采用后提交版；reject=整体拒绝',
          },
        },
        required: ['conflictId', 'action'],
        additionalProperties: false,
      },
      async run(args) {
        const conflictId = String(args.conflictId ?? '').trim();
        if (conflictId === '') throw new Error('conflictId 不能为空');
        const action = String(args.action ?? '');
        if (!['merged', 'rejectA', 'rejectB', 'reject'].includes(action)) throw new Error('未知 action');
        return agent('conflict_resolve', { conflictId, action });
      },
    }),
  ];
}
