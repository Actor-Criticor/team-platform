/**
 * 面板用的 Host HTTP 路由。
 *
 * 为什么走 `ctx.webServer` 而不是 DSH 的 Typert Remote：
 *  - Remote 那条链要在 Host/Client 两侧生成一堆声明与装配代码，对"一个面板
 *    读一份状态、发一个开关"来说太重了。
 *  - `ctx.webServer` 的命名路由是官方公开的扩展点，同一个 Web 服务、同源，
 *    浏览器侧一个 `fetch('/team-platform/api/state')` 就够。
 *
 * 契约（浏览器侧唯一依赖的接口，改这里必须同步 `client.js`）：
 *   GET  /team-platform/api/state   → { ok, teamd, active, workspaces, error }
 *   POST /team-platform/api/toggle  → { path, enabled } → { ok, ...state }
 *
 * @module team-platform-plugin/routes
 */

const ROUTE_PREFIX = '/team-platform/api';

/** 统一的 JSON 响应。 */
function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/** 读请求体（有上限，防止被灌爆）。 */
async function readBody(req, limitBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

/**
 * 注册面板路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} api
 * @param {() => Promise<object>} api.getState 返回面板状态快照
 * @param {(input: {path: string, enabled: boolean}) => Promise<object>} api.toggle 开关工作区
 * @param {(entry: object) => void} [api.logClient] 接收浏览器侧的诊断事件
 * @param {() => Promise<object>} [api.invite] 生成邀请包（转发 teamd）
 * @param {() => Promise<{unread: number}>} [api.unread] 侧边栏红点的未读数
 * @returns {() => void} 释放函数
 */
export function registerRoutes(ctx, api) {
  const disposers = [];

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/state`,
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: '只接受 GET' });
          return;
        }
        try {
          sendJson(res, 200, await api.getState());
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }),
  );

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/toggle`,
      async handler(req, res) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只接受 POST' });
          return;
        }
        try {
          const body = await readBody(req);
          const result = await api.toggle(body ?? {});
          sendJson(res, result?.ok === false ? 400 : 200, result);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }),
  );

  // 侧边栏红点：只返回未读数，轻量、可高频轮询
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/unread`,
      async handler(req, res) {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: '只接受 GET' });
          return;
        }
        try {
          if (typeof api.unread !== 'function') throw new Error('插件没有提供 unread 能力');
          sendJson(res, 200, { ok: true, ...(await api.unread()) });
        } catch (error) {
          sendJson(res, 200, { ok: false, unread: 0, error: String(error?.message ?? error) });
        }
      },
    }),
  );

  // 生成邀请包：浏览器不能直连 teamd（跨源），由 Host 代取
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/invite`,
      async handler(req, res) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只接受 POST' });
          return;
        }
        try {
          if (typeof api.invite !== 'function') throw new Error('插件没有提供 invite 能力');
          sendJson(res, 200, { ok: true, ...(await api.invite()) });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }),
  );

  // 浏览器侧诊断上报：面板打不开 / 打不开原因不可见时，靠这条把现场留下
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/client-log`,
      async handler(req, res) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只接受 POST' });
          return;
        }
        try {
          const body = await readBody(req);
          if (typeof api.logClient === 'function') api.logClient(body ?? {});
          sendJson(res, 200, { ok: true });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }),
  );

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 释放失败不影响其它路由
      }
    }
  };
}
