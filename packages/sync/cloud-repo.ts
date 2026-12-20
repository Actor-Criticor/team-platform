/**
 * 团队仓库存储层（Gitee 私有仓库当追加式信箱的底座）。
 *
 * - 只走 Gitee 的 Contents API + raw + commits，不依赖 git 命令。
 * - 写入串行：Gitee 对同一分支的并发提交会返回 400「文件新建失败」；本类把所有写请求
 *   排成一条队列，并对冲突/限流做退避重试（实测重试可成功）。
 * - 读取可并发；写入的内容都是不可变文件（事件批次、内容块），presence 是唯一会更新的文件。
 * - 0.4.0 起只支持 Gitee；`provider: 'gitee'` 字段保留用于兼容 0.3.5 数据。
 *
 * 令牌只出现在查询串里，不写日志、不进错误信息。
 */
import { silentLogger } from '../core/log.ts';
import type { Logger } from '../protocol/contracts.ts';
import type { CloudProvider, CloudSettings } from '../protocol/types.ts';

export type CloudRepoOptions = {
  log?: Logger;
  fetchImpl?: typeof fetch;
  /** 冲突/网络失败的重试次数（默认 6） */
  retryAttempts?: number;
  /** 退避基数（毫秒，默认 250） */
  retryBaseMs?: number;
};

export type CloudCommit = {
  sha: string;
  message: string;
  /** 提交时间（Gitee 服务端给的 ISO 时间解析结果）；用于在线判定，避免依赖成员机器时钟 */
  createdAt?: number;
  /** 本次响应时 Gitee 服务端的当前时间（HTTP Date 头）；与 createdAt 一起算提交年龄 */
  serverAt?: number;
};
export type CloudRepoProbe = { branch: string; defaultBranch: string; webUrl: string };
export type CloudRepoDescriptor = Pick<CloudSettings, 'provider' | 'owner' | 'repo' | 'branch' | 'apiBase'>;

export class CloudRepoError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'CloudRepoError';
    this.status = status;
  }
}

const GITEE_API_BASE = 'https://gitee.com/api/v5';
const USER_AGENT = 'team-platform/0.4.5';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitMs(base: number, attempt: number): number {
  const value = Math.min(1500, base * attempt);
  return value + Math.floor(Math.random() * Math.max(40, Math.floor(value * 0.35)));
}

function encodePath(relPath: string): string {
  return relPath
    .split('/')
    .filter((part) => part !== '')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function retryableWrite(status: number): boolean {
  return status === 0 || status === 400 || status === 408 || status === 409 || status === 422 || status === 429 || status >= 500;
}

function retryableRead(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export class CloudRepo {
  private config: CloudSettings;
  private log: Logger;
  private fetchImpl: typeof fetch;
  private retryAttempts: number;
  private retryBaseMs: number;
  private apiBase: string;
  private branchValue: string | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(config: CloudSettings, options: CloudRepoOptions = {}) {
    this.config = config;
    this.log = options.log ?? silentLogger();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.retryAttempts = options.retryAttempts ?? 6;
    this.retryBaseMs = options.retryBaseMs ?? 250;
    this.apiBase = (config.apiBase ?? GITEE_API_BASE).replace(/\/+$/, '');
  }

  get provider(): CloudProvider {
    return this.config.provider;
  }

  get webUrl(): string {
    return `https://gitee.com/${this.config.owner}/${this.config.repo}`;
  }

  /** 只读描述（不含令牌），给状态栏 / API 用。 */
  describe(): CloudRepoDescriptor {
    return {
      provider: this.config.provider,
      owner: this.config.owner,
      repo: this.config.repo,
      ...(this.config.branch ? { branch: this.config.branch } : {}),
      ...(this.config.apiBase ? { apiBase: this.config.apiBase } : {}),
    };
  }

  /** 探测仓库：校验令牌/地址，解析默认分支；失败抛可读错误。 */
  async probe(): Promise<CloudRepoProbe> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
      try {
        const res = await this.request('GET', this.repoRoute(), { timeoutMs: 20_000 });
        if (res.status === 200) {
          const data = (await res.json()) as { default_branch?: unknown };
          const defaultBranch = typeof data.default_branch === 'string' && data.default_branch !== '' ? data.default_branch : '';
          const branch = this.config.branch || defaultBranch || 'master';
          this.branchValue = branch;
          return { branch, defaultBranch: defaultBranch || 'master', webUrl: this.webUrl };
        }
        const text = await this.shortBody(res);
        if (res.status === 401 || res.status === 403) {
          throw new CloudRepoError(`团队仓库鉴权失败（HTTP ${res.status}），请检查令牌和仓库地址：${text}`, res.status);
        }
        if (res.status === 404) {
          throw new CloudRepoError(`团队仓库不存在，或令牌没有该仓库权限：${this.config.owner}/${this.config.repo}`, res.status);
        }
        lastError = new CloudRepoError(`读取团队仓库信息失败（HTTP ${res.status}）：${text}`, res.status);
        if (!retryableRead(res.status)) throw lastError;
      } catch (error) {
        if (error instanceof CloudRepoError && error.status !== 0 && !retryableRead(error.status)) throw error;
        lastError = error;
      }
      await sleep(waitMs(this.retryBaseMs, attempt));
    }
    throw lastError instanceof Error ? lastError : new CloudRepoError('无法访问团队仓库');
  }

  async branch(): Promise<string> {
    if (this.branchValue !== null) return this.branchValue;
    const info = await this.probe();
    return info.branch;
  }

  /** 读取原始字节；不存在返回 null。 */
  async readFile(relPath: string): Promise<Buffer | null> {
    const ref = encodeURIComponent(await this.branch());
    const route = `${this.repoRoute()}/raw/${encodePath(relPath)}?ref=${ref}`;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
      try {
        const res = await this.request('GET', route, { raw: true, timeoutMs: 240_000 });
        if (res.status === 200) return Buffer.from(await res.arrayBuffer());
        if (res.status === 404) {
          await res.arrayBuffer().catch(() => undefined);
          return null;
        }
        const text = await this.shortBody(res);
        if (res.status === 401 || res.status === 403) {
          throw new CloudRepoError(`团队仓库鉴权失败（HTTP ${res.status}），请检查令牌：${text}`, res.status);
        }
        lastError = new CloudRepoError(`读取团队仓库文件失败（HTTP ${res.status}）：${text}`, res.status);
        if (!retryableRead(res.status)) throw lastError;
      } catch (error) {
        if (error instanceof CloudRepoError && error.status !== 0 && !retryableRead(error.status)) throw error;
        lastError = error;
      }
      await sleep(waitMs(this.retryBaseMs, attempt));
    }
    throw lastError instanceof Error ? lastError : new CloudRepoError('读取团队仓库文件失败');
  }

  /** 读取文件元数据里的 sha；不存在返回 null。只用于小文件（presence）；大文件请直接读 raw。 */
  async fileSha(relPath: string): Promise<string | null> {
    const ref = encodeURIComponent(await this.branch());
    const route = `${this.repoRoute()}/contents/${encodePath(relPath)}?ref=${ref}`;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
      try {
        const res = await this.request('GET', route, { timeoutMs: 30_000 });
        if (res.status === 200) {
          const data = (await res.json()) as { sha?: unknown };
          return typeof data.sha === 'string' ? data.sha : null;
        }
        if (res.status === 404) {
          await res.arrayBuffer().catch(() => undefined);
          return null;
        }
        const text = await this.shortBody(res);
        if (res.status === 401 || res.status === 403) {
          throw new CloudRepoError(`团队仓库鉴权失败（HTTP ${res.status}），请检查令牌：${text}`, res.status);
        }
        lastError = new CloudRepoError(`读取团队仓库文件元数据失败（HTTP ${res.status}）：${text}`, res.status);
        if (!retryableRead(res.status)) throw lastError;
      } catch (error) {
        if (error instanceof CloudRepoError && error.status !== 0 && !retryableRead(error.status)) throw error;
        lastError = error;
      }
      await sleep(waitMs(this.retryBaseMs, attempt));
    }
    throw lastError instanceof Error ? lastError : new CloudRepoError('读取团队仓库文件元数据失败');
  }

  /**
   * 仓库里是否出现过某个路径（文件或目录）。
   *
   * 用提交记录判断而不是看当前是否有文件：即使以前有队伍用过、后来把 `events/` 删了，
   * 也算"用过"，避免把新队伍的事件混进旧队伍的提交历史/对象里。
   */
  async pathExists(relPath: string): Promise<boolean> {
    const commits = await this.listCommits({ path: relPath, perPage: 1, page: 1 });
    return commits.length > 0;
  }

  /**
   * 列出包含某路径（可为目录）的提交，新→旧。
   * Gitee 的 path 过滤按目录前缀工作（实测可用）。
   */
  async listCommits(input: { path: string; perPage?: number; page?: number }): Promise<CloudCommit[]> {
    const perPage = Math.max(1, Math.min(100, Math.floor(input.perPage ?? 100)));
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const ref = encodeURIComponent(await this.branch());
    const route = `${this.repoRoute()}/commits?sha=${ref}&path=${encodeURIComponent(input.path)}&per_page=${perPage}&page=${page}`;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
      try {
        const res = await this.request('GET', route, { timeoutMs: 30_000 });
        if (res.status === 200) {
          const dateHeader = Date.parse(res.headers.get('date') ?? '');
          const serverAt = Number.isFinite(dateHeader) ? dateHeader : undefined;
          const data = (await res.json()) as unknown;
          if (!Array.isArray(data)) return [];
          return data.map((item) => {
            const row = item as {
              sha?: unknown;
              commit?: {
                message?: unknown;
                author?: { date?: unknown };
                committer?: { date?: unknown };
              };
            };
            const dateText =
              typeof row.commit?.committer?.date === 'string'
                ? row.commit.committer.date
                : typeof row.commit?.author?.date === 'string'
                  ? row.commit.author.date
                  : '';
            const createdAt = Date.parse(dateText);
            return {
              sha: String(row.sha ?? ''),
              message: String(row.commit?.message ?? ''),
              ...(Number.isFinite(createdAt) ? { createdAt } : {}),
              ...(serverAt === undefined ? {} : { serverAt }),
            };
          });
        }
        if (res.status === 404) {
          await res.arrayBuffer().catch(() => undefined);
          return [];
        }
        const text = await this.shortBody(res);
        if (res.status === 401 || res.status === 403) {
          throw new CloudRepoError(`团队仓库鉴权失败（HTTP ${res.status}），请检查令牌：${text}`, res.status);
        }
        lastError = new CloudRepoError(`读取团队仓库提交记录失败（HTTP ${res.status}）：${text}`, res.status);
        if (!retryableRead(res.status)) throw lastError;
      } catch (error) {
        if (error instanceof CloudRepoError && error.status !== 0 && !retryableRead(error.status)) throw error;
        lastError = error;
      }
      await sleep(waitMs(this.retryBaseMs, attempt));
    }
    throw lastError instanceof Error ? lastError : new CloudRepoError('读取团队仓库提交记录失败');
  }

  /** 新建不可变文件（内容寻址/事件批次）；冲突自动重试，失败抛错。 */
  async createFile(relPath: string, data: Buffer, message: string): Promise<void> {
    return this.withWriteLock(async () => {
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
        try {
          await this.createRaw(relPath, data, message);
          return;
        } catch (error) {
          lastError = error;
          if (error instanceof CloudRepoError && !retryableWrite(error.status)) throw error;
        }
        await sleep(waitMs(this.retryBaseMs, attempt));
      }
      throw lastError instanceof Error ? lastError : new CloudRepoError('写入团队仓库失败');
    });
  }

  /** 更新文件（必须带旧 sha）；一般由 upsertFile 调用。 */
  async updateFile(relPath: string, data: Buffer, message: string, sha: string): Promise<void> {
    return this.withWriteLock(async () => {
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
        try {
          const route = `${this.repoRoute()}/contents/${encodePath(relPath)}`;
          const body = { content: data.toString('base64'), message, branch: await this.branch(), sha };
          const res = await this.request('PUT', route, { body, timeoutMs: 120_000 });
          if (res.status === 200 || res.status === 201) {
            await res.text().catch(() => undefined);
            return;
          }
          const text = await this.shortBody(res);
          lastError = new CloudRepoError(`更新团队仓库文件失败（HTTP ${res.status}）：${text}`, res.status);
          if (!retryableWrite(res.status)) throw lastError;
        } catch (error) {
          lastError = error;
          if (error instanceof CloudRepoError && error.status !== 0 && !retryableWrite(error.status)) throw error;
          if (error instanceof CloudRepoError && (error.status === 401 || error.status === 403)) throw error;
        }
        await sleep(waitMs(this.retryBaseMs, attempt));
      }
      throw lastError instanceof Error ? lastError : new CloudRepoError('更新团队仓库文件失败');
    });
  }

  /**
   * 新建或更新（先读 sha，再 PUT）。用于 presence 心跳：同一路径反复更新。
   * 并发/分支头变化时重新读 sha 再试。
   */
  async upsertFile(relPath: string, data: Buffer, message: string): Promise<void> {
    return this.withWriteLock(async () => {
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
        try {
          const sha = await this.fileSha(relPath);
          if (sha === null) await this.createRaw(relPath, data, message);
          else await this.updateRaw(relPath, data, message, sha);
          return;
        } catch (error) {
          lastError = error;
          if (error instanceof CloudRepoError && (error.status === 401 || error.status === 403)) throw error;
          if (error instanceof CloudRepoError && !retryableWrite(error.status)) throw error;
        }
        await sleep(waitMs(this.retryBaseMs, attempt));
      }
      throw lastError instanceof Error ? lastError : new CloudRepoError('更新团队仓库文件失败');
    });
  }

  /* ------------------------------ 内部 ----------------------------- */

  private repoRoute(): string {
    return `/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}`;
  }

  private async request(
    method: string,
    route: string,
    options: { body?: unknown; raw?: boolean; timeoutMs?: number } = {},
  ): Promise<Response> {
    const url = new URL(this.apiBase + route);
    // Gitee 的鉴权走查询串；令牌不进日志、不进错误信息。
    url.searchParams.set('access_token', this.config.token);
    const headers: Record<string, string> = {
      'user-agent': USER_AGENT,
      accept: options.raw ? 'application/octet-stream' : 'application/json',
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return this.fetchImpl(url.toString(), {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
    });
  }

  private async shortBody(res: Response): Promise<string> {
    try {
      const text = await res.text();
      let message = text;
      try {
        const data = JSON.parse(text) as { message?: unknown; error?: unknown };
        message = String(data.message ?? data.error ?? text);
      } catch {
        // 非 JSON 响应
      }
      return message.replace(/\s+/g, ' ').slice(0, 180);
    } catch {
      return '';
    }
  }

  private async createRaw(relPath: string, data: Buffer, message: string): Promise<void> {
    const route = `${this.repoRoute()}/contents/${encodePath(relPath)}`;
    const body = { content: data.toString('base64'), message, branch: await this.branch() };
    const res = await this.request('POST', route, { body, timeoutMs: 240_000 });
    if (res.status === 200 || res.status === 201) {
      await res.text().catch(() => undefined);
      return;
    }
    const text = await this.shortBody(res);
    throw new CloudRepoError(`写入团队仓库失败（HTTP ${res.status}）：${text}`, res.status);
  }

  private async updateRaw(relPath: string, data: Buffer, message: string, sha: string): Promise<void> {
    const route = `${this.repoRoute()}/contents/${encodePath(relPath)}`;
    const body = { content: data.toString('base64'), message, branch: await this.branch(), sha };
    const res = await this.request('PUT', route, { body, timeoutMs: 240_000 });
    if (res.status === 200 || res.status === 201) {
      await res.text().catch(() => undefined);
      return;
    }
    const text = await this.shortBody(res);
    throw new CloudRepoError(`更新团队仓库文件失败（HTTP ${res.status}）：${text}`, res.status);
  }

  private async withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task, task);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** 解析用户填的仓库地址（`https://gitee.com/owner/repo` 或 `owner/repo`）；只认 Gitee。 */
export function parseCloudRepo(
  input: string,
  provider: CloudProvider = 'gitee',
): { provider: CloudProvider; owner: string; repo: string } | null {
  if (provider !== 'gitee') return null;
  const text = String(input ?? '').trim();
  if (text === '') return null;
  const urlMatch = text.match(/^(?:https?:\/\/)?(?:www\.)?gitee\.com\/([^/\s]+)\/([^/\s?#]+?)(?:\.git)?\/?$/i);
  const shortMatch = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  const match = urlMatch ?? shortMatch;
  if (match === null) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  if (owner === '' || repo === '') return null;
  return { provider: 'gitee', owner, repo };
}

