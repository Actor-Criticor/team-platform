/**
 * 测试用「假 Gitee」：内存仓库 + Contents/raw/commits 三组接口。
 * 只实现 CloudRepo 用到的形状，不模拟网络延迟；可用 failWrites 模拟并发写冲突。
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/**
 * 测试用「假 Gitee」：内存仓库 + Contents/raw/commits 三组接口。
 * 只实现 CloudRepo 用到的形状，不模拟网络延迟；可用 failWrites 模拟并发写冲突。
 * `beforeRead` 可在某个文件被 raw 读取前挂起（加入快路径测试用）；`seed` 预置已有文件/提交（占用检查测试用）。
 */
export type MockCloud = {
  apiBase: string;
  files: Map<string, Buffer>;
  commits: Array<{ sha: string; message: string; paths: string[]; createdAt: number }>;
  requests: { count: number };
  /** 预置一个文件（不经过 API，直接写入内存仓库 + 一条提交记录）。 */
  seed(path: string, data: Buffer | string, message?: string): void;
  stop(): Promise<void>;
};

export async function createMockCloud(
  options: {
    token?: string;
    failWrites?: number;
    conflictWrites?: number;
    beforeRead?: (path: string) => Promise<void> | void;
  } = {},
): Promise<MockCloud> {
  const token = options.token ?? 'test-token';
  let failWrites = options.failWrites ?? 0;
  let conflictWrites = options.conflictWrites ?? 0;
  const files = new Map<string, Buffer>();
  const commits: Array<{ sha: string; message: string; paths: string[]; createdAt: number }> = [];
  const requests = { count: 0 };
  let seq = 0;
  // 与真实 Gitee/Git 一样：文件 sha 由内容决定（同一内容反复读到的 sha 相同）
  const shaOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

  const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      date: new Date().toUTCString(),
    });
    res.end(text);
  };

  async function readBody(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      requests.count += 1;
      const url = new URL(req.url ?? '/', 'http://mock.local');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';
      if (url.searchParams.get('access_token') !== token) {
        sendJson(res, 401, { message: 'bad credentials' });
        return;
      }
      // 仓库信息
      if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
        sendJson(res, 200, { default_branch: 'master' });
        return;
      }
      // 提交列表（path 按目录前缀过滤，新→旧）
      const commitsMatch = /^\/repos\/[^/]+\/[^/]+\/commits$/.exec(pathname);
      if (method === 'GET' && commitsMatch !== null) {
        const filter = url.searchParams.get('path') ?? '';
        const perPage = Math.max(1, Math.min(100, Number(url.searchParams.get('per_page') ?? '100')));
        const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
        const matched = commits.filter((commit) => filter === '' || commit.paths.some((p) => p === filter || p.startsWith(`${filter}/`)));
        const slice = matched.slice((page - 1) * perPage, page * perPage);
        sendJson(
          res,
          200,
          slice.map((commit) => ({
            sha: commit.sha,
            commit: {
              message: commit.message,
              author: { date: new Date(commit.createdAt).toISOString() },
              committer: { date: new Date(commit.createdAt).toISOString() },
            },
          })),
        );
        return;
      }
      // raw
      const rawMatch = /^\/repos\/[^/]+\/[^/]+\/raw\/(.+)$/.exec(pathname);
      if (method === 'GET' && rawMatch !== null) {
        const filePath = decodeURIComponent(rawMatch[1]!);
        if (options.beforeRead !== undefined) await options.beforeRead(filePath);
        const data = files.get(filePath);
        if (data === undefined) {
          sendJson(res, 404, { message: 'not found' });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length });
        res.end(data);
        return;
      }
      // contents 元数据 / 新建 / 更新
      const contentsMatch = /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(pathname);
      if (contentsMatch !== null) {
        const filePath = decodeURIComponent(contentsMatch[1]!);
        if (method === 'GET') {
          const data = files.get(filePath);
          if (data === undefined) {
            sendJson(res, 404, { message: 'not found' });
            return;
          }
          sendJson(res, 200, { type: 'file', sha: shaOf(data), size: data.length, name: filePath.split('/').pop() });
          return;
        }
        if (method === 'POST' || method === 'PUT') {
          if (conflictWrites > 0) {
            conflictWrites -= 1;
            sendJson(res, 400, { message: '文件新建失败' });
            return;
          }
          if (failWrites > 0) {
            failWrites -= 1;
            sendJson(res, 400, { message: '文件新建失败' });
            return;
          }
          let body: { content?: unknown; message?: unknown; sha?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            sendJson(res, 400, { message: 'bad json' });
            return;
          }
          if (typeof body.content !== 'string') {
            sendJson(res, 400, { message: 'missing content' });
            return;
          }
          const data = Buffer.from(body.content, 'base64');
          // 与真实 Gitee 一致：空文件内容会被 Contents API 拒绝（400 content is empty）
          if (data.length === 0) {
            sendJson(res, 400, { messages: ['content is empty'] });
            return;
          }
          if (method === 'POST') {
            if (files.has(filePath)) {
              sendJson(res, 400, { message: '文件新建失败' });
              return;
            }
          } else {
            const current = files.get(filePath);
            if (current === undefined || shaOf(current) !== body.sha) {
              sendJson(res, 409, { message: 'sha mismatch' });
              return;
            }
          }
          files.set(filePath, data);
          seq += 1;
          commits.unshift({
            sha: `c${seq.toString(16).padStart(8, '0')}`,
            message: String(body.message ?? ''),
            paths: [filePath],
            createdAt: Date.now(),
          });
          sendJson(res, method === 'POST' ? 201 : 200, { content: { sha: shaOf(data), path: filePath } });
          return;
        }
        sendJson(res, 405, { message: 'method not allowed' });
        return;
      }
      sendJson(res, 404, { message: 'unknown route' });
    })().catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { message: (error as Error).message });
      else res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    apiBase: `http://127.0.0.1:${address.port}`,
    files,
    commits,
    requests,
    seed(filePath: string, data: Buffer | string, message = `seed:${filePath}`) {
      files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
      seq += 1;
      commits.unshift({ sha: `s${seq.toString(16).padStart(8, '0')}`, message, paths: [filePath], createdAt: Date.now() });
    },
    async stop() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
