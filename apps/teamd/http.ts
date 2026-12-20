/**
 * teamd HTTP 接口：REST + SSE。全部 JSON。
 * 两条通道（MCP 工具 / 图形工作台）共用同一后端，不出现 git 概念。
 */
import http from 'node:http';
import { SubmitError } from '../../packages/core/submit.ts';
import { autoCaptureFromMessage, type Ledger } from '../../packages/core/ledger.ts';
import type { SubmitService } from '../../packages/core/submit.ts';
import type { WorkstateTracker } from '../../packages/core/workstate.ts';
import type { SyncEngine } from '../../packages/sync/engine.ts';
import { ValidationError } from './validate.ts';

import { EV, isComputeEventType } from '../../packages/protocol/events.ts';
import { streamStatic } from './static.ts';
import type { ComputeSurface, HttpDeps } from './http-types.ts';
import { handleAgentRequest } from './agent.ts';
import {
  baselineOf,
  buildConflictPreview,
  buildStatus,
  cancelRequest,
  computeJobsView,
  decideCompute,
  delegateConflict,
  emptyInbox,
  ensureStagedContent,
  inboxView,
  ledgerAppend,
  listChangesView,
  notifyConflictResolution,
  publicCloud,
  publicConflict,
  publicProject,
  publicSubmission,
  pullRepo,
  remindSubmission,
  requestCompute,
  resolveConflictBy,
  resolveReviewers,
  revokeLease,
  setPresenceState,
  submitChanges,
} from './services.ts';
import { previewFile } from './preview.ts';
import {
  buildCenter,
  decideComputeRequest,
  foldCompute,
  describePaths,
  ackCenter,
  dismissMessages,
  markMessagesRead,
  markRead,
  readSeenLamport,
  type CenterDeps,
} from './center.ts';
import type { CAS, EventBus, Logger, Store } from '../../packages/protocol/contracts.ts';
import type {
  Conflict,
  ConflictResolution,
  PresenceState,
  Project,
  Submission,
  TeamConfig,
  TeamEvent,
} from '../../packages/protocol/types.ts';

const MAX_BODY = 4 * 1024 * 1024;

/**
 * `/api/status` 里变更列表的条数上限。
 * 工作区可能有一万多个变更文件，整表序列化一次要几百毫秒，而这个接口是被轮询的。
 * 总数另用 `changesTotal` 给出。
 */
const STATUS_CHANGE_LIMIT = 200;

export type { ComputeSurface, HttpDeps };

export function createHttpServer(deps: HttpDeps): http.Server {
  const startedAt = Date.now();
  const server = http.createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      deps.log.error('HTTP 处理失败', { url: req.url, error: message });
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof SubmitError || error instanceof ValidationError) {
        sendJson(res, error.httpStatus ?? 400, { ok: false, code: error.code, error: message });
        return;
      }
      sendJson(res, 500, { ok: false, error: message });
    });
  });

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      sendJson(res, 204, {});
      return;
    }
    const url = new URL(req.url ?? '/', 'http://teamd.local');
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method ?? 'GET';

    // 静态工作台
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      await streamStatic(res, 'index.html');
      return;
    }
    if (
      method === 'GET' &&
      (pathname === '/app.js' || pathname === '/style.css' || pathname.startsWith('/lib/'))
    ) {
      await streamStatic(res, pathname.slice(1));
      return;
    }

    if (!pathname.startsWith('/api')) {
      sendJson(res, 404, { ok: false, error: '未知路径' });
      return;
    }

    /* ------------------------------ 基础 ------------------------------ */

    if (method === 'GET' && pathname === '/api/health') {
      // 轻量心跳：**不许**触发任何扫盘/重算。面板、MCP 转发、外部探活都用它。
      // `/api/status` 是"给工作台看的一屏数据"，代价高得多，不要拿它当探活。
      const state = deps.state();
      const project = state.projectId === null ? null : deps.store.getProject(state.projectId);
      sendJson(res, 200, {
        ok: true,
        nodeId: deps.config.nodeId,
        memberId: deps.config.memberId,
        displayName: deps.config.displayName,
        agentId: deps.agentId(),
        workspaceDir: deps.config.workspaceDir,
        projectId: state.projectId,
        projectName: project?.name ?? null,
        baselineSnapshotId: state.projectId === null ? null : (deps.store.latestSnapshot(state.projectId)?.snapshotId ?? null),
        uptimeMs: Date.now() - startedAt,
        compute: deps.compute?.enabled ?? false,
      });
      return;
    }

    /* ----------------------- AI 固定动作通道 ------------------------ */
    // AI 工具只允许打这一个入口：动作枚举 + 白名单参数，避免任意注入
    if (pathname === '/api/agent') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只接受 POST' });
        return;
      }
      const payload = await readJson(req);
      const result = await handleAgentRequest(deps, payload);
      sendJson(res, result.status, result.body);
      return;
    }

    if (method === 'GET' && pathname === '/api/status') {
      // 新节点 join 竞态兜底：轮询状态时顺手补齐缺失的本地基线
      deps.healBase?.();
      sendJson(res, 200, buildStatus(deps));
      return;
    }

    if (method === 'GET' && pathname === '/api/stream') {
      openStream(req, res);
      return;
    }

    if (method === 'GET' && pathname === '/api/projects') {
      const projects = deps.store.listProjects().map((project) => ({
        projectId: project.projectId,
        name: project.name,
        leaderId: project.leaderId,
        createdAt: project.createdAt,
        members: deps.store.listMembers(project.projectId).filter((m) => m.status === 'active').length,
      }));
      sendJson(res, 200, { projects, current: deps.state().projectId });
      return;
    }

    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJson(req);
      const name = String(body.name ?? '').trim();
      if (name === '') throw new SubmitError('BAD_NAME', '项目名不能为空');
      const result = await deps.createProject({
        name,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        ...(body.cloud === undefined ? {} : { cloud: body.cloud }),
      });
      sendJson(res, 200, { ok: true, project: publicProject(result.project), invite: result.invite });
      return;
    }

    if (method === 'POST' && pathname === '/api/join') {
      const body = await readJson(req);
      const invite = String(body.invite ?? '').trim();
      if (invite === '') throw new SubmitError('BAD_INVITE', '邀请包为空');
      const result = await deps.joinProject({
        invite,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        ...(body.preview === true ? { preview: true } : {}),
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    /* ------------ 台账自动抽取（由 DSH 插件在轮次结束时触发） ----------- */

    const ledgerAutoMatch = /^\/api\/projects\/([^/]+)\/ledger\/auto$/.exec(pathname);
    if (ledgerAutoMatch !== null && method === 'POST') {
      const autoPid = ledgerAutoMatch[1]!;
      if (deps.state().projectId !== autoPid) {
        sendJson(res, 404, { ok: false, error: '本机未加入该项目' });
        return;
      }
      const autoBody = await readJson(req);
      const entries = autoCaptureFromMessage(deps.ledger, {
        projectId: autoPid,
        author: String(autoBody.author ?? deps.config.displayName),
        text: String(autoBody.text ?? ''),
        refs: Array.isArray(autoBody.refs) ? (autoBody.refs as string[]) : [],
      });
      sendJson(res, 200, { ok: true, written: entries.length, entries });
      return;
    }

    /* --------------------------- 项目内接口 --------------------------- */

    const projectMatch = /^\/api\/projects\/([^/]+)\/([a-z-]+)$/.exec(pathname);
    if (projectMatch !== null) {
      const pid = projectMatch[1]!;
      const action = projectMatch[2]!;
      const state = deps.state();
      if (state.projectId !== pid) {
        sendJson(res, 404, { ok: false, error: '本机未加入该项目' });
        return;
      }
      const project = deps.store.getProject(pid);
      if (project === null) {
        sendJson(res, 404, { ok: false, error: '项目不存在' });
        return;
      }

      if (action === 'invite' && method === 'POST') {
        const invite = deps.buildInvite(project);
        sendJson(res, 200, { ok: true, invite });
        return;
      }

      if (action === 'workstate' && method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') ?? '');
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 200;
        sendJson(res, 200, listChangesView(deps, limit));
        return;
      }

      if (action === 'diff' && method === 'GET') {
        const relPath = url.searchParams.get('path') ?? '';
        if (relPath === '') throw new SubmitError('BAD_PATH', '缺少 path 参数');
        const preview = state.submit === null ? null : state.submit.preview(relPath);
        sendJson(res, 200, { ok: true, ...(preview ?? { path: relPath, status: 'unchanged', unified: '' }) });
        return;
      }

      if (action === 'submit' && method === 'POST') {
        const body = await readJson(req);
        const outcome = submitChanges(deps, body);
        sendJson(res, outcome.ok === false ? 409 : 200, outcome);
        return;
      }

      if (action === 'files' && method === 'GET') {
        const relDir = url.searchParams.get('path') ?? '';
        if (url.searchParams.get('recursive') === '1') {
          sendJson(res, 200, { ok: true, ...deps.repoFiles(relDir) });
          return;
        }
        sendJson(res, 200, { ok: true, ...deps.repoDir(relDir) });
        return;
      }

      if (action === 'log' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? '80');
        sendJson(res, 200, {
          ok: true,
          entries: deps.changeLog(Number.isFinite(limit) ? limit : 80),
        });
        return;
      }

      if (action === 'pull' && method === 'POST') {
        sendJson(res, 200, await pullRepo(deps));
        return;
      }

      if (action === 'submissions' && method === 'GET') {
        const status = url.searchParams.get('status');
        const forMe = url.searchParams.get('forMe') === '1';
        let list = deps.store.listSubmissions(pid, status === null ? undefined : (status as Submission['status']));
        if (forMe) {
          list = list.filter(
            (item) => item.reviewers.includes(deps.config.memberId) || item.memberId === deps.config.memberId,
          );
        }
        sendJson(res, 200, { ok: true, submissions: list.map(publicSubmission) });
        return;
      }

      if (action === 'conflicts' && method === 'GET') {
        const status = url.searchParams.get('status');
        const list = deps.store.listConflicts(pid, status === 'all' ? undefined : ((status as 'open' | 'resolved') ?? 'open'));
        sendJson(res, 200, { ok: true, conflicts: list.map(publicConflict) });
        return;
      }

      if (action === 'members' && method === 'GET') {
        const members = deps.store.listMembers(pid);
        const presence = deps.store.listPresence(pid);
        const now = Date.now();
        sendJson(res, 200, {
          ok: true,
          members: members.map((member) => {
            const row = presence.find((item) => item.memberId === member.memberId);
            return {
              memberId: member.memberId,
              displayName: member.displayName,
              role: member.role,
              status: member.status,
              joinedAt: member.joinedAt,
              deviceName: member.deviceName,
              presence: row?.state ?? 'present',
              connection: row === undefined || now - row.lastSeen > 60_000 ? 'disconnected' : row.connection,
              lastSeen: row?.lastSeen ?? null,
            };
          }),
        });
        return;
      }

      if (action === 'ledger' && method === 'GET') {
        sendJson(res, 200, { ok: true, entries: deps.store.listLedger(pid, 200) });
        return;
      }

      if (action === 'ledger' && method === 'POST') {
        const body = await readJson(req);
        sendJson(res, 200, ledgerAppend(deps, body));
        return;
      }
    }

    /* ------------------------- 提交 / 冲突 操作 ------------------------ */

    const submissionMatch = /^\/api\/submissions\/([^/]+)\/(approve|reject|remind)$/.exec(pathname);
    if (submissionMatch !== null && method === 'POST') {
      const submissionId = submissionMatch[1]!;
      const action = submissionMatch[2]!;
      const state = deps.state();
      if (state.submit === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
      const body = await readJson(req);

      if (action === 'approve') {
        await ensureStagedContent(deps, submissionId);
        const result = state.submit.approve(submissionId, deps.config.memberId, typeof body.reason === 'string' ? body.reason : null);
        sendJson(res, result.ok ? 200 : 409, { ok: result.ok, ...result });
        return;
      }
      if (action === 'reject') {
        const result = state.submit.reject(submissionId, deps.config.memberId, typeof body.reason === 'string' ? body.reason : null);
        sendJson(res, 200, { ok: result.ok, message: result.message });
        return;
      }
      // 提醒：只发事件，不改变状态、不自动通过
      sendJson(res, 200, remindSubmission(deps, submissionId));
      return;
    }

    const conflictPreviewMatch = /^\/api\/conflicts\/([^/]+)\/preview$/.exec(pathname);
    if (conflictPreviewMatch !== null && method === 'GET') {
      const conflictId = conflictPreviewMatch[1]!;
      const conflict = deps.store.getConflict(conflictId);
      if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
      // 后提交方的文件内容可能还没同步到本机，看差异前先补一次（失败就显示"不存在"）
      try {
        await ensureStagedContent(deps, conflict.submissionId);
      } catch {
        // 拉不到也允许预览，只是后提交版会显示为空
      }
      sendJson(res, 200, { ok: true, ...buildConflictPreview(deps, conflictId) });
      return;
    }

    const conflictViewMatch = /^\/api\/conflicts\/([^/]+)\/view$/.exec(pathname);
    if (conflictViewMatch !== null && method === 'GET') {
      const conflictId = conflictViewMatch[1]!;
      const conflict = deps.store.getConflict(conflictId);
      if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
      try {
        await ensureStagedContent(deps, conflict.submissionId);
      } catch {
        // 拉不到内容就显示不可预览
      }
      const side = String(url.searchParams.get('side') ?? 'later');
      const relPath = String(url.searchParams.get('path') ?? '');
      const item = conflict.paths.find((entry) => entry.path === relPath);
      if (item === undefined) throw new SubmitError('BAD_PATH', '冲突里没有这个文件');
      const entry = side === 'earlier' ? item.head : side === 'base' ? item.base : item.mine;
      if (entry === null || entry === undefined) {
        sendJson(res, 200, {
          ok: true,
          kind: 'binary',
          mime: 'application/octet-stream',
          text: null,
          raw: false,
          size: 0,
          note: side === 'earlier' ? '先提交版没有这个文件' : '后提交版没有这个文件',
        });
        return;
      }
      if (!deps.cas.has(entry.hash)) throw new SubmitError('BLOB_MISSING', '文件内容还没同步到本机，请稍后重试');
      const buffer = deps.cas.get(entry.hash);
      const preview = previewFile(buffer, relPath);
      sendJson(res, 200, {
        ok: true,
        ...preview,
        side,
        path: relPath,
        rawUrl:
          preview.raw === true
            ? `/api/conflicts/${encodeURIComponent(conflictId)}/file?side=${side}&path=${encodeURIComponent(relPath)}`
            : null,
      });
      return;
    }

    const conflictFileMatch = /^\/api\/conflicts\/([^/]+)\/file$/.exec(pathname);
    if (conflictFileMatch !== null && method === 'GET') {
      const conflictId = conflictFileMatch[1]!;
      const conflict = deps.store.getConflict(conflictId);
      if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
      const side = String(url.searchParams.get('side') ?? 'later');
      const relPath = String(url.searchParams.get('path') ?? '');
      const item = conflict.paths.find((entry) => entry.path === relPath);
      if (item === undefined) throw new SubmitError('BAD_PATH', '冲突里没有这个文件');
      const entry = side === 'earlier' ? item.head : side === 'base' ? item.base : item.mine;
      if (entry === null || entry === undefined || !deps.cas.has(entry.hash)) {
        throw new SubmitError('BLOB_MISSING', '文件内容不存在');
      }
      const preview = previewFile(deps.cas.get(entry.hash), relPath);
      const data = deps.cas.get(entry.hash);
      res.writeHead(200, {
        'content-type': preview.mime,
        'content-length': data.length,
        'cache-control': 'no-store',
      });
      res.end(data);
      return;
    }

    const conflictMaterializeMatch = /^\/api\/conflicts\/([^/]+)\/materialize$/.exec(pathname);
    if (conflictMaterializeMatch !== null && method === 'POST') {
      const conflictId = conflictMaterializeMatch[1]!;
      const result = deps.materializeConflict(conflictId);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    const conflictDelegateMatch = /^\/api\/conflicts\/([^/]+)\/delegate$/.exec(pathname);
    if (conflictDelegateMatch !== null && method === 'POST') {
      sendJson(res, 200, delegateConflict(deps, conflictDelegateMatch[1]!));
      return;
    }

    const conflictMatch = /^\/api\/conflicts\/([^/]+)\/resolve$/.exec(pathname);
    if (conflictMatch !== null && method === 'POST') {
      const body = await readJson(req);
      const outcome = await resolveConflictBy(deps, conflictMatch[1]!, body.action);
      sendJson(res, outcome.ok === false ? 409 : 200, outcome);
      return;
    }

    if (method === 'GET' && pathname === '/api/inbox') {
      sendJson(res, 200, inboxView(deps));
      return;
    }

    /* --------------------------- 消息中心 --------------------------- */

    if (method === 'GET' && pathname === '/api/center') {
      sendJson(res, 200, buildCenter(deps.center, deps.config.memberId));
      return;
    }

    if (method === 'POST' && pathname === '/api/center/dismiss') {
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((item) => String(item)) : [];
      const total = dismissMessages(deps.store, deps.config.memberId, ids);
      sendJson(res, 200, { ok: true, dismissed: ids.length, total });
      return;
    }

    if (method === 'POST' && pathname === '/api/center/ack') {
      const body = await readJson(req);
      const lamport = Number(body.lamport ?? 0);
      const state = deps.state();
      // 兼容旧工作台（只带 lamport）：事件条数水位用"确认时的当前条数"补齐，
      // 否则旧客户端确认后红点会因 ackEventCount 仍为 0 而一直亮着。
      const currentCount = state.projectId === null ? 0 : deps.store.eventCount(state.projectId);
      const parsedCount = Number(body.eventCount ?? currentCount);
      const eventCount = Number.isFinite(parsedCount) ? parsedCount : currentCount;
      const ack = ackCenter(
        deps.store,
        deps.config.memberId,
        Number.isFinite(lamport) ? lamport : 0,
        eventCount,
      );
      sendJson(res, 200, { ok: true, ackLamport: ack, ackEventCount: eventCount });
      return;
    }

    if (method === 'POST' && pathname === '/api/center/read') {
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((item) => String(item)) : [];
      const total = markMessagesRead(deps.store, deps.config.memberId, ids);
      // 兼容旧语义：顺手推进 lamport 水位
      const lamport = Number(body.lamport ?? 0);
      const seen = markRead(deps.store, deps.config.memberId, Number.isFinite(lamport) ? lamport : 0);
      sendJson(res, 200, { ok: true, marked: ids.length, total, seenLamport: seen });
      return;
    }

    /* --------------------------- 在场状态 --------------------------- */

    if (method === 'POST' && pathname === '/api/presence') {
      const body = await readJson(req);
      const result = setPresenceState(deps, body);
      sendJson(res, result.status, result.body);
      return;
    }

    /* --------------------------- 仓库位置 --------------------------- */

    if (pathname === '/api/project/cloud') {
      const state = deps.state();
      if (state.projectId === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
      if (method === 'GET') {
        const project = deps.store.getProject(state.projectId);
        if (project === null) throw new SubmitError('NO_PROJECT', '项目不存在');
        const cloud = project.cloud;
        const status = state.sync === null ? null : state.sync.status();
        sendJson(res, 200, {
          ok: true,
          bound: cloud !== undefined,
          // 0.4.0 起新队伍建队即绑定、之后不可改；未绑定只可能是旧项目（可一次性绑定/导入邀请包）
          locked: cloud !== undefined,
          cloud: cloud === undefined ? null : publicCloud(cloud),
          sync:
            status === null
              ? null
              : {
                  connection: status.connection,
                  lastError: status.lastError ?? null,
                  outbox: status.outbox,
                  cursor: status.cursor,
                  cloud: status.cloud ?? null,
                },
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const result = await deps.setCloud(body);
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 405, { ok: false, error: '只接受 GET / POST' });
      return;
    }

  if (method === 'GET' && pathname === '/api/repo') {
      sendJson(res, 200, { ok: true, repo: deps.repo() });
      return;
    }

    if (method === 'POST' && pathname === '/api/repo') {
      // 仓库位置由平台托管（启用工作区/建项目/加入项目时自动创建「仓库<编码>」），不允许手动改
      sendJson(res, 403, {
        ok: false,
        code: 'REPO_LOCKED',
        error: '仓库位置由平台自动管理，不允许更改',
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/repo/mkdir') {
      const body = await readJson(req);
      const result = deps.repoMkdir(String(body.path ?? ''));
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && pathname === '/api/compute/enabled') {
      const body = await readJson(req);
      const result = await deps.setComputeEnabled(body.enabled === true);
      sendJson(res, 200, { ok: true, ...result, compute: deps.compute?.enabled ? deps.compute.status() : null });
      return;
    }

    /* --------------------------- 算力协商 --------------------------- */

    if (method === 'POST' && pathname === '/api/compute/request') {
      const body = await readJson(req);
      sendJson(res, 200, requestCompute(deps, body));
      return;
    }

    if (method === 'POST' && pathname === '/api/compute/decide') {
      const body = await readJson(req);
      sendJson(res, 200, decideCompute(deps, body));
      return;
    }

    if (method === 'POST' && pathname === '/api/compute/cancel') {
      const body = await readJson(req);
      sendJson(res, 200, cancelRequest(deps, body));
      return;
    }

    if (method === 'POST' && pathname === '/api/compute/revoke') {
      const body = await readJson(req);
      sendJson(res, 200, revokeLease(deps, body));
      return;
    }

    /* ----------------------- 本机代持任务 ----------------------- */

    if (method === 'GET' && pathname === '/api/compute/jobs') {
      sendJson(res, 200, computeJobsView(deps));
      return;
    }

    const jobKillMatch = /^\/api\/compute\/jobs\/([^/]+)\/kill$/.exec(pathname);
    if (jobKillMatch !== null && method === 'POST') {
      if (deps.compute?.enabled !== true) throw new SubmitError('COMPUTE_OFF', '算力模块未启用');
      const killed = deps.compute.kill(decodeURIComponent(jobKillMatch[1]!));
      sendJson(res, 200, { ok: killed, message: killed ? '已终止该任务' : '任务不存在或已结束' });
      return;
    }

    /* ----------------------- 冲突：退回某一方 ----------------------- */

    const bounceMatch = /^\/api\/conflicts\/([^/]+)\/bounce$/.exec(pathname);
    if (bounceMatch !== null && method === 'POST') {
      const conflictId = bounceMatch[1]!;
      const body = await readJson(req);
      const state = deps.state();
      if (state.submit === null) throw new SubmitError('NO_PROJECT', '本机尚未加入项目');
      const conflict = deps.store.getConflict(conflictId);
      if (conflict === null) throw new SubmitError('NO_CONFLICT', '冲突不存在');
      const target = String(body.target ?? 'later') === 'earlier' ? 'earlier' : 'later';
      const reason = String(body.reason ?? '').trim();
      // 退回后提交者 = 主干保留先到版本（rejectA）；退回先提交者 = 采用后到版本（rejectB）
      const action: ConflictResolution = target === 'earlier' ? 'rejectB' : 'rejectA';
      await ensureStagedContent(deps, conflict.submissionId);
      const result = state.submit.resolveConflict(conflictId, action, deps.config.memberId);
      const submission = deps.store.getSubmission(conflict.submissionId);
      const head = deps.store.latestSnapshot(conflict.projectId);
      const members = deps.store.listMembers(conflict.projectId);
      const earlierMember = head === null ? null : (members.find((m) => m.displayName === head.author)?.memberId ?? null);
      const mention = target === 'later' ? [submission?.memberId] : [earlierMember];
      deps.bus.emit(
        EV.MESSAGE_POSTED,
        {
          channel: 'human',
          kind: 'conflict-bounce',
          text:
            target === 'later'
              ? `冲突处理：你的提交被退回，主干保留先到版本${reason === '' ? '' : `｜理由：${reason}`}`
              : `冲突处理：你先前合入的版本被后提交者取代${reason === '' ? '' : `｜理由：${reason}`}`,
          refs: [`conflict:${conflictId}`],
          mention: mention.filter((id): id is string => typeof id === 'string' && id !== ''),
        },
        [`conflict:${conflictId}`],
      );
      sendJson(res, 200, { ok: result.ok, message: result.message, target });
      return;
    }

    /* ----------------------------- 算力 ----------------------------- */

    if (pathname === '/api/compute/state' && method === 'POST') {
      if (deps.compute === null || !deps.compute.enabled) {
        sendJson(res, 404, { ok: false, error: '算力模块未启用（设备级开关关闭）' });
        return;
      }
      const body = await readJson(req);
      const next = String(body.state ?? '');
      if (!isValidPresence(next)) throw new SubmitError('BAD_STATE', '状态只能是 away/present/busy');
      deps.compute.setState(next as PresenceState);
      sendJson(res, 200, { ok: true, state: next });
      return;
    }

    if (pathname === '/api/compute/status' && method === 'GET') {
      if (deps.compute === null || !deps.compute.enabled) {
        sendJson(res, 404, { ok: false, error: '算力模块未启用（设备级开关关闭）' });
        return;
      }
      sendJson(res, 200, { ok: true, ...deps.compute.status() });
      return;
    }

    sendJson(res, 404, { ok: false, error: '未知接口', path: pathname, method });
  }

  /* ------------------------------ 辅助 ------------------------------ */

    function openStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');

    const send = (event: TeamEvent): void => {
      try {
        // 必须是不带 `event:` 的默认 message 事件：工作台用 EventSource.onmessage 监听。
        // 带上 `event: <type>` 会被浏览器派发成命名事件，onmessage 永远收不到（只能等轮询兜底）。
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // 客户端已断开
      }
    };
    const off = deps.bus.on(send);
    const timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(timer);
      }
    }, 15_000);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('close', () => {
      clearInterval(timer);
      off();
    });
  }

  async function readJson(req: http.IncomingMessage): Promise<Record<string, any>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > MAX_BODY) throw new SubmitError('BODY_TOO_LARGE', '请求体过大');
      chunks.push(buffer);
    }
    if (size === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return parsed !== null && typeof parsed === 'object' ? parsed : {};
    } catch {
      throw new SubmitError('BAD_JSON', 'JSON 解析失败');
    }
  }

  return server;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  });
  res.end(text);
}

/** 算力事件只存不解释：状态接口里单独列一层，逻辑上仍属于模块。 */
export function splitComputeEvents(events: TeamEvent[]): { core: TeamEvent[]; compute: TeamEvent[] } {
  const core: TeamEvent[] = [];
  const compute: TeamEvent[] = [];
  for (const event of events) {
    if (isComputeEventType(event.type) || event.type === EV.COMPUTE_STATE_CHANGED) compute.push(event);
    else core.push(event);
  }
  return { core, compute };
}
