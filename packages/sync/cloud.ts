/**
 * 团队仓库同步引擎（Gitee 私有仓库当"追加式信箱"）。
 *
 * 仓库布局：
 *   events/<nodeId>/<批次>.jsonl   事件批次（不可变；每台机器只写自己的目录）
 *   objects/<hash>                 小内容（≤5MB）整文件
 *   objects/<hash>/<i> + m         大内容分块 + 块清单
 *   presence/<memberId>.json       在线心跳（唯一会更新的文件）
 *
 * 语义与 Hub 兼容模式一致：事件幂等落库、Lamport 排序、快照内容按需拉取、冲突与审批逻辑不变。
 * 区别只在于传输：没有 SSE/长连接，靠轮询 + 写队列；Gitee 写入必须串行（并发提交会 400）。
 *
 * 加入快路径：拉事件后先保证**最新快照**的清单和内容可用（`pullOnce` 只等这一份），
 * 历史快照内容在后台补齐，不阻塞新成员落地工作副本和第一次提交。
 */
import { sha256Hex } from '../platform/encoding.ts';
import { EV } from '../protocol/events.ts';
import { silentLogger } from '../core/log.ts';
import type { CAS, Logger, Store } from '../protocol/contracts.ts';
import type {
  CloudSettings,
  ConnectionState,
  Manifest,
  PresenceRow,
  PresenceState,
  TeamEvent,
} from '../protocol/types.ts';
import type { SyncEngine, SyncStatus } from './engine.ts';
import type { EventLog } from './eventlog.ts';
import { BlobSync, manifestHashes, type BlobTransport } from './blob.ts';
import { manifestsInEvent } from './client.ts';
import { CloudRepo } from './cloud-repo.ts';
import { PresenceTracker } from './presence.ts';

type MetaCapableStore = Store & {
  getMeta?(key: string): string | null;
  setMeta?(key: string, value: string): void;
};

export type CloudSyncOptions = {
  cloud: CloudSettings;
  projectId: string;
  nodeId: string;
  memberId: string;
  store: MetaCapableStore;
  eventLog: EventLog;
  cas: CAS;
  log?: Logger;
  /** 事件轮询间隔（毫秒，默认 8s） */
  pollMs?: number;
  /** 在线状态轮询间隔（毫秒，默认 15s）；与事件轮询解耦，避免在线状态轮询拖慢消息接收 */
  presencePollMs?: number;
  /** 心跳间隔（毫秒，默认 20s）；团队仓库在线判定阈值 60s */
  heartbeatMs?: number;
  /** 最新快照的清单与内容真正落库后回调（用于刷新工作副本变更列表） */
  onSnapshotReady?: (snapshotId: string) => void;
  now?: () => number;
  retryBaseMs?: number;
  maxBackoffMs?: number;
};

const DEFAULT_POLL_MS = 8_000;
const DEFAULT_PRESENCE_POLL_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 20_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const OWN_BATCH_EVENTS = 100;
const OWN_BATCH_BYTES = 1_500_000;
const EVENT_PREFIX = 'tp:events:';
const PRESENCE_PREFIX = 'tp:presence:';
/** 整文件上限：Gitee 单文件 50MB，5MB 整传最省请求；更大内容按 5MB 分块。 */
const WHOLE_LIMIT = 5 * 1024 * 1024;

/**
 * 空内容的哈希。
 * Gitee Contents API 拒绝空文件（HTTP 400「content is empty」），所以 0 字节内容**不写对象**：
 * 空内容的哈希是固定的，本地 CAS 与远端都按这个哈希隐式还原，不占仓库空间。
 */
const EMPTY_HASH = sha256Hex(Buffer.alloc(0));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventPathFromCommit(message: string): string | null {
  const first = message.split('\n')[0] ?? '';
  if (!first.startsWith(EVENT_PREFIX)) return null;
  const value = first.slice(EVENT_PREFIX.length).trim();
  return value.startsWith('events/') ? value : null;
}

function presenceMemberFromCommit(message: string): string | null {
  const first = message.split('\n')[0] ?? '';
  if (!first.startsWith(PRESENCE_PREFIX)) return null;
  const value = first.slice(PRESENCE_PREFIX.length).trim();
  return /^m_[A-Za-z0-9]+$/.test(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 因果回放顺序：lamport 升序；同 lamport 用 createdAt/origin/eventId 保证稳定。 */
function compareEvents(left: TeamEvent, right: TeamEvent): number {
  return (
    left.lamport - right.lamport ||
    left.createdAt - right.createdAt ||
    (left.origin < right.origin ? -1 : left.origin > right.origin ? 1 : 0) ||
    (left.eventId < right.eventId ? -1 : left.eventId > right.eventId ? 1 : 0)
  );
}

/* --------------------------- 内容块传输 --------------------------- */

class CloudBlobTransport implements BlobTransport {
  private repo: CloudRepo;
  private store: MetaCapableStore;
  private keyPrefix: string;
  private log: Logger;

  constructor(repo: CloudRepo, store: MetaCapableStore, keyPrefix: string, log: Logger) {
    this.repo = repo;
    this.store = store;
    this.keyPrefix = keyPrefix;
    this.log = log;
  }

  private getMeta(key: string): string | null {
    try {
      return typeof this.store.getMeta === 'function' ? this.store.getMeta(this.keyPrefix + key) : null;
    } catch {
      return null;
    }
  }

  private setMeta(key: string, value: string): void {
    try {
      if (typeof this.store.setMeta === 'function') this.store.setMeta(this.keyPrefix + key, value);
    } catch {
      // meta 写不进去不影响主流程（只会多一次探测/上传）
    }
  }

  /** 写一个不可变对象；如果并发冲突但远端内容已经一致，视为成功。 */
  private async createImmutable(path: string, data: Buffer, message: string): Promise<void> {
    try {
      await this.repo.createFile(path, data, message);
    } catch (error) {
      try {
        const remote = await this.repo.readFile(path);
        if (remote !== null && remote.equals(data)) return;
      } catch {
        // 远端也读不到就把原始错误抛出去
      }
      throw new Error(`写入内容对象 ${path}（${data.length} 字节）失败：${(error as Error).message}`);
    }
  }

  async putBlob(hash: string, data: Buffer): Promise<void> {
    if (this.getMeta(hash) !== null) return;
    if (data.length === 0) {
      if (hash !== EMPTY_HASH) throw new Error(`空内容哈希不一致：${hash.slice(0, 12)}`);
      this.setMeta(hash, 'empty');
      return;
    }
    const limit = WHOLE_LIMIT;
    if (data.length <= limit) {
      await this.createImmutable(`objects/${hash}`, data, `tp:obj:${hash}`);
      this.setMeta(hash, 'single');
      return;
    }
    const chunkSize = limit;
    const chunkCount = Math.ceil(data.length / chunkSize);
    for (let index = 0; index < chunkCount; index += 1) {
      const part = data.subarray(index * chunkSize, Math.min(data.length, (index + 1) * chunkSize));
      await this.createImmutable(`objects/${hash}/${index}`, part, `tp:obj:${hash}:${index}`);
    }
    const meta = Buffer.from(JSON.stringify({ size: data.length, chunks: chunkCount }), 'utf8');
    await this.createImmutable(`objects/${hash}/m`, meta, `tp:objm:${hash}`);
    this.setMeta(hash, 'chunked');
  }

  async getBlob(hash: string): Promise<Buffer | null> {
    if (hash === EMPTY_HASH) {
      this.setMeta(hash, 'empty');
      return Buffer.alloc(0);
    }
    const known = this.getMeta(hash);
    try {
      if (known !== 'chunked') {
        const single = await this.repo.readFile(`objects/${hash}`);
        if (single !== null) {
          if (sha256Hex(single) === hash) {
            this.setMeta(hash, 'single');
            return single;
          }
          this.log.warn('团队仓库内容校验失败（整文件）', { hash: hash.slice(0, 12) });
        }
        if (known === 'single') return null;
      }
      const metaRaw = await this.repo.readFile(`objects/${hash}/m`);
      if (metaRaw === null) return null;
      let chunks = 0;
      try {
        const parsed = JSON.parse(metaRaw.toString('utf8')) as { chunks?: unknown };
        chunks = Number(parsed.chunks ?? 0);
      } catch {
        return null;
      }
      if (!Number.isFinite(chunks) || chunks <= 0 || chunks > 1024) return null;
      const parts = await Promise.all(
        Array.from({ length: chunks }, (_, index) => this.repo.readFile(`objects/${hash}/${index}`)),
      );
      if (parts.some((part) => part === null)) return null;
      const data = Buffer.concat(parts as Buffer[]);
      if (sha256Hex(data) !== hash) {
        this.log.warn('团队仓库内容校验失败（分块）', { hash: hash.slice(0, 12) });
        return null;
      }
      this.setMeta(hash, 'chunked');
      return data;
    } catch (error) {
      this.log.warn('拉取团队仓库内容失败', { hash: hash.slice(0, 12), error: (error as Error).message });
      return null;
    }
  }

  async hasBlobs(hashes: string[]): Promise<string[]> {
    // 空内容天然"远端已有"（对象不存在，由哈希隐含），不要再尝试上传。
    return hashes.filter((hash) => hash === EMPTY_HASH || this.getMeta(hash) !== null);
  }
}

/* --------------------------- 同步引擎 --------------------------- */

export class CloudSyncClient implements SyncEngine {
  private options: CloudSyncOptions;
  private repo: CloudRepo;
  private store: MetaCapableStore;
  private eventLog: EventLog;
  private cas: CAS;
  private log: Logger;
  private pollMs: number;
  private presencePollMs: number;
  private lastPresencePollAt = 0;
  private heartbeatMs: number;
  private baseBackoffMs: number;
  private maxBackoffMs: number;
  private now: () => number;

  private state: ConnectionState = 'disconnected';
  private cursorValue = 0;
  private backoffMs: number;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(event: TeamEvent) => void>();
  private blobSync: BlobSync;
  private presence: PresenceTracker;
  private lastError: string | null = null;
  private lastWriteError: string | null = null;
  /** 最新快照的内容还没拉齐（例如网络抖动导致部分 blob 失败），下一轮继续补 */
  private lastContentError: string | null = null;
  private reconnectCount = 0;

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private branchValue: string | null = null;
  private repoKey: string;
  private ownCursor = 0;
  private seeded = false;
  private seenFiles = new Set<string>();
  private initialSyncDone = false;
  /** 上一轮有事件文件读取失败：下一轮必须全量翻页补齐，不能因为首页已见文件就提前停止。 */
  private forceFullScan = false;
  private pendingManifests = new Map<string, string>();
  /** 已收到、还没开始拉内容的快照事件：snapshotId -> event */
  private pendingSnapshotEvents = new Map<string, TeamEvent>();
  /** 正在拉内容的快照：snapshotId -> promise */
  private snapshotPulls = new Map<string, Promise<void>>();
  /** 已知的最新快照（Lamport 最大）；加入快路径只等它，不等历史 */
  private latestSnapshotId: string | null = null;
  private latestSnapshotLamport = -1;
  private presenceShas = new Map<string, string>();

  private chain: Promise<unknown> = Promise.resolve();
  private waitResolve: (() => void) | null = null;
  private waitTimer: NodeJS.Timeout | null = null;

  constructor(options: CloudSyncOptions) {
    this.options = options;
    this.store = options.store;
    this.eventLog = options.eventLog;
    this.cas = options.cas;
    this.log = options.log ?? silentLogger();
    this.pollMs = Math.max(200, options.pollMs ?? DEFAULT_POLL_MS);
    this.presencePollMs = Math.max(
      this.pollMs,
      options.presencePollMs ?? DEFAULT_PRESENCE_POLL_MS,
    );
    this.heartbeatMs = Math.max(500, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.baseBackoffMs = options.retryBaseMs ?? BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.now = options.now ?? Date.now;
    this.backoffMs = this.baseBackoffMs;
    this.cursorValue = options.store.getCursor(options.projectId);
    this.repoKey = `${options.cloud.provider}:${options.cloud.owner}/${options.cloud.repo}`;
    this.repo = new CloudRepo(options.cloud, { log: this.log.child('repo') });
    const transport = new CloudBlobTransport(
      this.repo,
      this.store,
      `cloud:${this.repoKey}:blob:`,
      this.log.child('blob'),
    );
    this.blobSync = new BlobSync({ cas: options.cas, transport });
    this.presence = new PresenceTracker({
      projectId: options.projectId,
      memberId: options.memberId,
      heartbeatMs: this.heartbeatMs,
      now: this.now,
    });
  }

  get connection(): ConnectionState {
    return this.state;
  }

  get cursor(): number {
    return this.cursorValue;
  }

  get presenceState(): PresenceState {
    return this.presence.state;
  }

  status(): SyncStatus {
    return {
      mode: 'cloud',
      connection: this.state,
      cursor: this.cursorValue,
      outbox: this.store.outboxCount(),
      hubUrl: this.repo.webUrl,
      cloud: {
        provider: this.options.cloud.provider,
        owner: this.options.cloud.owner,
        repo: this.options.cloud.repo,
        ...(this.branchValue !== null ? { branch: this.branchValue } : {}),
      },
      backoffMs: this.backoffMs,
      reconnects: this.reconnectCount,
      lastError: this.lastError ?? this.lastWriteError ?? this.lastContentError,
    };
  }

  onEvent(listener: (event: TeamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setPresence(next: PresenceState): void {
    this.presence.setState(next);
    this.presence.heartbeat();
    try {
      this.store.setPresence(this.presence.row());
    } catch {
      // 本地写不进去不影响同步
    }
    void this.publishPresence();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.log.info('团队仓库同步启动', {
      repo: this.repo.webUrl,
      provider: this.options.cloud.provider,
    });
    this.eventLog.restore?.(this.options.projectId);
    this.loopPromise = this.loop();
    this.heartbeatTimer = setInterval(() => {
      this.presence.heartbeat();
      if (this.state === 'connected') void this.publishPresence();
    }, this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  async waitConnected(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.state === 'connected') return true;
      await sleep(50);
    }
    return this.state === 'connected';
  }

  async stop(): Promise<void> {
    if (!this.running && this.loopPromise === null) return;
    this.running = false;
    this.wake();
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.presence.setConnection('disconnected');
    try {
      this.store.setPresence(this.presence.row());
    } catch {
      // 忽略
    }
    // 下线尽量告诉队友（最多等 800ms，不阻塞退出）
    await Promise.race([this.publishPresence(), sleep(800)]);
    if (this.loopPromise !== null) {
      await Promise.race([this.loopPromise, sleep(2_000)]);
    }
    this.state = 'disconnected';
  }

  async pushOutbox(): Promise<{ pushed: number; blobs: number }> {
    if (!this.running) return { pushed: 0, blobs: 0 };
    return this.runExclusive(async () => {
      await this.ensureInit();
      return this.flushOwnUnlocked();
    });
  }

  async pullOnce(): Promise<{ pulled: number }> {
    if (!this.running) return { pulled: 0 };
    try {
      await this.ensureInit();
    } catch (error) {
      this.lastError = (error as Error).message;
      return { pulled: 0 };
    }
    const pulled = await this.runExclusive(async () => {
      const count = await this.pollEventsUnlocked();
      await this.retryPendingUnlocked('补拉后');
      await this.ensureLatestSnapshotContentUnlocked();
      await this.pollPresenceUnlocked();
      this.lastPresencePollAt = this.now();
      return count;
    });
    // 加入快路径：只等最新快照的清单+内容；历史快照的内容在后台继续补。
    await this.waitForLatestSnapshot();
    return { pulled };
  }

  async ensureBlobs(hashes: string[]): Promise<string[]> {
    if (hashes.length === 0) return [];
    await this.ensureInit();
    const result = await this.blobSync.pull(hashes);
    return result.failed;
  }

  /* ------------------------------ 主循环 ----------------------------- */

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.ensureInit();
        await this.runExclusive(() => this.tickUnlocked());
        this.markConnected();
        this.backoffMs = this.baseBackoffMs;
        await this.wait(this.pollMs);
      } catch (error) {
        this.lastError = (error as Error).message;
        if (!this.running) break;
        this.log.warn('团队仓库同步失败', { error: this.lastError });
        this.markDisconnected();
        this.reconnectCount += 1;
        await this.wait(this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      }
    }
  }

  private async tickUnlocked(): Promise<void> {
    await this.seedIfNeededUnlocked();
    await this.pollEventsUnlocked();
    await this.retryPendingUnlocked('心跳');
    await this.ensureLatestSnapshotContentUnlocked();
    // 在线状态不是消息主链路：按较慢的节奏轮询，省下的请求留给事件轮询
    const now = this.now();
    if (now - this.lastPresencePollAt >= this.presencePollMs) {
      await this.pollPresenceUnlocked();
      this.lastPresencePollAt = now;
    }
    await this.flushOwnUnlocked();
  }

  private markConnected(): void {
    this.lastError = null;
    if (this.state === 'connected') return;
    this.state = 'connected';
    this.presence.setConnection('connected');
    this.log.info('团队仓库已连接', { repo: this.repo.webUrl });
    void this.publishPresence();
  }

  private markDisconnected(): void {
    const wasConnected = this.state === 'connected';
    this.state = 'disconnected';
    this.presence.setConnection('disconnected');
    if (wasConnected) void this.publishPresence();
  }

  /* ------------------------------ 初始化 ----------------------------- */

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise === null) this.initPromise = this.initInternal();
    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  private async initInternal(): Promise<void> {
    const info = await this.repo.probe();
    this.branchValue = info.branch;
    try {
      const rawSeen = this.metaGet('seen');
      const parsed = rawSeen === null ? [] : (JSON.parse(rawSeen) as unknown);
      if (Array.isArray(parsed)) {
        this.seenFiles = new Set(parsed.filter((item): item is string => typeof item === 'string'));
      }
    } catch {
      this.seenFiles = new Set();
    }
    this.ownCursor = Number(this.metaGet('ownCursor') ?? '0') || 0;
    this.seeded = this.metaGet('seeded') === '1';
    this.initialized = true;
    this.log.info('团队仓库已就绪', { repo: this.repo.webUrl, branch: info.branch });
  }

  private metaKey(name: string): string {
    return `cloud:${this.repoKey}:${this.options.projectId}:${name}`;
  }

  private metaGet(name: string): string | null {
    try {
      return typeof this.store.getMeta === 'function' ? this.store.getMeta(this.metaKey(name)) : null;
    } catch {
      return null;
    }
  }

  private metaSet(name: string, value: string): void {
    try {
      if (typeof this.store.setMeta === 'function') this.store.setMeta(this.metaKey(name), value);
    } catch {
      // 忽略
    }
  }

  private saveSeen(): void {
    this.metaSet('seen', JSON.stringify([...this.seenFiles]));
  }

  /* ------------------------------ 事件读取 ----------------------------- */

  private async pollEventsUnlocked(): Promise<number> {
    /**
     * 先把本轮遇到的事件全部读出来，再按 Lamport 因果序回放。
     *
     * Gitee 的 commits 列表是新→旧；如果边读边回放，迟到加入的节点会先看到
     * `submit.accepted`、后看到 `submit.requested`，于是 accepted 被忽略、提交永远停在
     * 待审批。事件文件不可变，收集完再排序不会增加网络请求，只是多占一点内存。
     *
     * 读失败时**不能**把文件标记为已见：否则这条事件在本机永久丢失、队友的消息就真的
     * "收不到"了。这里让整轮 poll 抛错并进入退避重试，读不到的文件下轮重新读。
     */
    const collected: TeamEvent[] = [];
    const newFiles: string[] = [];
    const fullScan = !this.initialSyncDone || this.forceFullScan;
    let page = 1;
    for (;;) {
      const commits = await this.repo.listCommits({ path: 'events', perPage: 100, page });
      if (commits.length === 0) break;
      let newOnPage = 0;
      let sawSeen = false;
      for (const commit of commits) {
        const path = eventPathFromCommit(commit.message);
        if (path === null) continue;
        if (this.seenFiles.has(path)) {
          sawSeen = true;
          continue;
        }
        if (!this.running) return 0;
        let data: Buffer | null = null;
        try {
          data = await this.repo.readFile(path);
        } catch (error) {
          this.forceFullScan = true;
          throw error;
        }
        if (data === null) {
          this.forceFullScan = true;
          throw new Error(`团队仓库事件文件不存在或读取失败：${path}`);
        }
        for (const line of data.toString('utf8').split('\n')) {
          if (line.trim() === '') continue;
          let event: TeamEvent;
          try {
            event = JSON.parse(line) as TeamEvent;
          } catch {
            this.log.warn('团队仓库事件行不是合法 JSON，已跳过', { path });
            continue;
          }
          collected.push(event);
        }
        newFiles.push(path);
        newOnPage += 1;
      }
      if (commits.length < 100) break;
      if (!fullScan) {
        // 增量：新提交一定在最新页顶部；一旦遇到已见过的文件，更旧的就都见过了
        if (sawSeen || newOnPage === 0) break;
      } else if (!this.forceFullScan && newOnPage === 0 && sawSeen) {
        // 首次同步：翻页到没有新东西/页尾
        break;
      }
      page += 1;
      if (page > 200) break;
    }

    collected.sort(compareEvents);
    let pulled = 0;
    for (const event of collected) {
      if (this.handleEvent(event)) pulled += 1;
    }
    for (const path of newFiles) this.seenFiles.add(path);
    if (newFiles.length > 0) this.saveSeen();
    this.initialSyncDone = true;
    this.forceFullScan = false;
    this.startSnapshotPulls();
    return pulled;
  }

  private handleEvent(event: TeamEvent): boolean {
    if (!isRecord(event) || event.projectId !== this.options.projectId) return false;
    let isNew = false;
    try {
      isNew = this.eventLog.appendRemote(event);
    } catch (error) {
      this.log.warn('团队仓库事件落库失败', { eventId: (event as { eventId?: unknown }).eventId, error: (error as Error).message });
      return false;
    }
    if (event.lamport > this.cursorValue) {
      this.cursorValue = event.lamport;
      this.store.setCursor(this.options.projectId, this.cursorValue);
    }
    if (!isNew) return false;
    if (event.type === EV.SNAPSHOT_CREATED) this.rememberSnapshotEvent(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.error('事件监听器抛错', { error: (error as Error).message });
      }
    }
    return true;
  }

  /** 记下快照事件，等本轮事件读完后按"最新优先"安排拉取。 */
  private rememberSnapshotEvent(event: TeamEvent): void {
    const payload = (event.payload ?? {}) as { snapshotId?: unknown; manifestHash?: unknown };
    if (typeof payload.snapshotId !== 'string' || typeof payload.manifestHash !== 'string') return;
    if (event.lamport > this.latestSnapshotLamport) {
      this.latestSnapshotLamport = event.lamport;
      this.latestSnapshotId = payload.snapshotId;
    }
    this.pendingSnapshotEvents.set(payload.snapshotId, event);
  }

  /**
   * 本轮收到的快照事件：最新的一份立刻开始拉；
   * 其余的等最新这份完成后在后台拉（加入快路径不阻塞）。
   */
  private startSnapshotPulls(): void {
    if (this.pendingSnapshotEvents.size === 0) return;
    const events = [...this.pendingSnapshotEvents.values()].sort(
      (a, b) => b.lamport - a.lamport || b.createdAt - a.createdAt,
    );
    this.pendingSnapshotEvents.clear();
    const newest = events[0]!;
    const newestPull = this.startSnapshotPull(newest);
    const rest = events.slice(1);
    const startRest = (): void => {
      if (!this.running) return;
      for (const event of rest) this.startSnapshotPull(event);
    };
    if (newestPull === undefined) startRest();
    else void newestPull.finally(startRest);
  }

  private startSnapshotPull(event: TeamEvent): Promise<void> | undefined {
    const payload = (event.payload ?? {}) as { snapshotId?: string; manifestHash?: string };
    if (typeof payload.snapshotId !== 'string' || typeof payload.manifestHash !== 'string') return undefined;
    if (this.store.getSnapshot(this.options.projectId, payload.snapshotId) !== null) return undefined;
    const existing = this.snapshotPulls.get(payload.snapshotId);
    if (existing !== undefined) return existing;
    const snapshotId = payload.snapshotId;
    const pull = this.pullSnapshot(event)
      .catch((error: unknown) => {
        this.log.warn('拉取团队仓库快照失败', { error: (error as Error).message });
      })
      .finally(() => {
        this.snapshotPulls.delete(snapshotId);
      });
    this.snapshotPulls.set(snapshotId, pull);
    return pull;
  }

  /** 加入快路径：等最新快照的内容落地（最多追三轮，防止等待期间又来了更新的快照）。 */
  private async waitForLatestSnapshot(): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const id = this.latestSnapshotId;
      if (id === null) return;
      const pull = this.snapshotPulls.get(id);
      if (pull === undefined) return;
      await Promise.allSettled([pull]);
    }
  }

  private async pullSnapshot(event: TeamEvent): Promise<void> {
    const payload = (event.payload ?? {}) as { snapshotId?: string; manifestHash?: string };
    if (typeof payload.snapshotId !== 'string' || typeof payload.manifestHash !== 'string') return;
    if (this.store.getSnapshot(this.options.projectId, payload.snapshotId) !== null) return;
    const data = await this.getBlobSafe(payload.manifestHash);
    if (data === null) {
      this.log.warn('团队仓库缺清单 blob，稍后重试', { snapshotId: payload.snapshotId });
      this.rememberPending(payload.snapshotId, payload.manifestHash);
      return;
    }
    this.pendingManifests.delete(payload.snapshotId);
    this.storeManifest(payload.snapshotId, data);
    const manifest = JSON.parse(data.toString('utf8')) as Manifest;
    await this.blobSync.pull(manifestHashes(manifest));
    this.notifySnapshotReady(payload.snapshotId);
  }

  /** 只通知最新快照：历史快照补齐时不重复触发工作副本刷新。 */
  private notifySnapshotReady(snapshotId: string): void {
    if (this.latestSnapshotId !== null && snapshotId !== this.latestSnapshotId) return;
    const callback = this.options.onSnapshotReady;
    if (callback === undefined) return;
    try {
      callback(snapshotId);
    } catch (error) {
      this.log.warn('快照就绪回调失败', { error: (error as Error).message });
    }
  }

  private storeManifest(snapshotId: string, data: Buffer): void {
    const manifest = JSON.parse(data.toString('utf8')) as {
      snapshotId: string | null;
      parent: string | null;
      author: string;
      message: string;
      createdAt: number;
      files: Record<string, { hash: string; size: number; mode: string }>;
    };
    this.store.putSnapshot(this.options.projectId, { ...manifest, snapshotId: manifest.snapshotId ?? snapshotId });
  }

  private rememberPending(snapshotId: string, manifestHash: string): void {
    if (this.pendingManifests.has(snapshotId)) return;
    this.pendingManifests.set(snapshotId, manifestHash);
    const delays = [800, 2_000, 5_000];
    delays.forEach((delay) => {
      const timer = setTimeout(() => {
        if (!this.running) return;
        void this.runExclusive(() => this.retryPendingUnlocked('退避重试')).catch(() => undefined);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  private async retryPendingUnlocked(reason: string): Promise<number> {
    if (this.pendingManifests.size === 0) return 0;
    let recovered = 0;
    for (const [snapshotId, manifestHash] of Array.from(this.pendingManifests.entries())) {
      if (this.store.getSnapshot(this.options.projectId, snapshotId) !== null) {
        this.pendingManifests.delete(snapshotId);
        continue;
      }
      const data = await this.getBlobSafe(manifestHash);
      if (data === null) continue;
      this.pendingManifests.delete(snapshotId);
      this.storeManifest(snapshotId, data);
      const manifest = JSON.parse(data.toString('utf8')) as Manifest;
      const result = await this.blobSync.pull(manifestHashes(manifest));
      if (result.failed.length > 0) {
        this.log.warn('快照内容仍有缺失', { snapshotId, missing: result.failed.length, reason });
      }
      this.notifySnapshotReady(snapshotId);
      recovered += 1;
      this.log.info('补齐团队仓库快照清单', { snapshotId, reason });
    }
    return recovered;
  }

  /**
   * 最新快照的内容补齐：快照事件到了，但个别 blob 可能因网络抖动没拉下来。
   * 每轮只检查 CAS 缺哪些、缺才发请求；补不齐会在 lastError 里显示"同步异常"，下一轮继续。
   */
  private async ensureLatestSnapshotContentUnlocked(): Promise<void> {
    const manifest = this.store.latestSnapshot(this.options.projectId);
    if (manifest === null) {
      this.lastContentError = null;
      return;
    }
    const missing = manifestHashes(manifest).filter((hash) => !this.cas.has(hash));
    if (missing.length === 0) {
      this.lastContentError = null;
      return;
    }
    const result = await this.blobSync.pull(missing);
    if (result.failed.length > 0) {
      this.lastContentError = `最新快照有 ${result.failed.length} 个文件内容未拉取，正在重试`;
      this.log.warn('最新快照内容缺失，稍后重试', { missing: result.failed.length });
      return;
    }
    this.lastContentError = null;
    this.log.info('最新快照内容已补齐', { files: missing.length });
    this.notifySnapshotReady(manifest.snapshotId);
  }

  private async getBlobSafe(hash: string): Promise<Buffer | null> {
    try {
      return await this.blobSyncPullOne(hash);
    } catch {
      return null;
    }
  }

  /** 通过 BlobSync 的通道拉单个内容（用于清单）。 */
  private async blobSyncPullOne(hash: string): Promise<Buffer | null> {
    if (this.cas.has(hash)) return this.cas.get(hash);
    const failed = await this.blobSync.pull([hash]);
    if (failed.failed.length > 0 || !this.cas.has(hash)) return null;
    return this.cas.get(hash);
  }

  /* ------------------------------ 事件写入 ----------------------------- */

  private listEventsFrom(startLamport: number, filter?: (event: TeamEvent) => boolean): TeamEvent[] {
    const out: TeamEvent[] = [];
    const seen = new Set<string>();
    let cursor = Math.max(0, Math.floor(startLamport));
    for (let page = 0; page < 200; page += 1) {
      const rows = this.store.eventsSince(this.options.projectId, cursor, 500);
      if (rows.length === 0) break;
      for (const event of rows) {
        if (seen.has(event.eventId)) continue;
        seen.add(event.eventId);
        if (filter === undefined || filter(event)) out.push(event);
      }
      if (rows.length < 500) break;
      const last = rows[rows.length - 1]!;
      const next = Math.max(cursor, last.lamport - 1);
      if (next === cursor) break;
      cursor = next;
    }
    return out;
  }

  private collectOwnEvents(): TeamEvent[] {
    return this.listEventsFrom(this.ownCursor, (event) => event.origin === this.options.nodeId && event.lamport > this.ownCursor);
  }

  private collectAllEvents(): TeamEvent[] {
    return this.listEventsFrom(0);
  }

  private splitBatches(events: TeamEvent[]): TeamEvent[][] {
    const batches: TeamEvent[][] = [];
    let current: TeamEvent[] = [];
    let bytes = 0;
    for (const event of events) {
      const size = Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;
      if (current.length > 0 && (current.length >= OWN_BATCH_EVENTS || bytes + size > OWN_BATCH_BYTES)) {
        batches.push(current);
        current = [];
        bytes = 0;
      }
      current.push(event);
      bytes += size;
    }
    if (current.length > 0) batches.push(current);
    return batches;
  }

  private async pushSnapshotBlobs(events: TeamEvent[]): Promise<number> {
    let pushed = 0;
    for (const event of events) {
      for (const manifest of manifestsInEvent(event, this.store, this.options.projectId)) {
        const hash = this.cas.putManifest(manifest);
        const result = await this.blobSync.push([hash, ...manifestHashes(manifest)]);
        pushed += result.pushed;
      }
    }
    return pushed;
  }

  private async createEventFile(path: string, data: Buffer): Promise<boolean> {
    try {
      await this.repo.createFile(path, data, `${EVENT_PREFIX}${path}`);
      return true;
    } catch (error) {
      try {
        const remote = await this.repo.readFile(path);
        if (remote !== null && remote.equals(data)) return true;
      } catch {
        // 读不到就按失败处理
      }
      this.lastWriteError = `写入团队仓库事件失败：${(error as Error).message}`;
      return false;
    }
  }

  private async uploadEventBatchesUnlocked(
    events: TeamEvent[],
    options: { markSent: boolean },
  ): Promise<{ pushed: number; blobs: number; failure: string | null }> {
    let pushed = 0;
    let blobs = 0;
    for (const batch of this.splitBatches(events)) {
      if (!this.running) return { pushed, blobs, failure: null };
      try {
        blobs += await this.pushSnapshotBlobs(batch);
      } catch (error) {
        return { pushed, blobs, failure: `上传内容失败：${(error as Error).message}` };
      }
      const maxLamport = Math.max(...batch.map((event) => event.lamport));
      const random = Math.random().toString(36).slice(2, 8);
      const path = `events/${this.options.nodeId}/${String(maxLamport).padStart(10, '0')}-${Date.now().toString(36)}-${random}.jsonl`;
      const data = Buffer.from(`${batch.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
      const ok = await this.createEventFile(path, data);
      if (!ok) {
        return { pushed, blobs, failure: this.lastWriteError ?? '写入团队仓库事件失败' };
      }
      this.seenFiles.add(path);
      this.saveSeen();
      const own = batch.filter((event) => event.origin === this.options.nodeId);
      if (own.length > 0) {
        const maxOwn = Math.max(...own.map((event) => event.lamport));
        if (maxOwn > this.ownCursor) {
          this.ownCursor = maxOwn;
          this.metaSet('ownCursor', String(this.ownCursor));
        }
      }
      if (options.markSent) this.eventLog.markSent(batch.map((event) => event.eventId));
      pushed += batch.length;
    }
    return { pushed, blobs, failure: null };
  }

  private async flushOwnUnlocked(): Promise<{ pushed: number; blobs: number }> {
    if (!this.running) return { pushed: 0, blobs: 0 };
    const own = this.collectOwnEvents();
    if (own.length === 0) return { pushed: 0, blobs: 0 };
    const result = await this.uploadEventBatchesUnlocked(own, { markSent: true });
    if (result.failure !== null) {
      this.lastWriteError = result.failure;
      this.log.warn('团队仓库事件推送未完成，稍后重试', { error: result.failure, pushed: result.pushed });
    } else {
      this.lastWriteError = null;
    }
    return { pushed: result.pushed, blobs: result.blobs };
  }

  /**
   * 首次绑定团队仓库时，把本地已有的全部事件（包括从旧 Hub 收到的其他成员事件）上传一次，
   * 这样即使某个成员暂时没上线，他的历史也不会在新成员的视图里缺一块。
   * 之后只上传本机 origin 的新事件。
   */
  private async seedIfNeededUnlocked(): Promise<void> {
    if (this.seeded) return;
    if (this.store.eventCount(this.options.projectId) === 0) {
      this.seeded = true;
      this.metaSet('seeded', '1');
      return;
    }
    const events = this.collectAllEvents();
    if (events.length === 0) {
      this.seeded = true;
      this.metaSet('seeded', '1');
      return;
    }
    const result = await this.uploadEventBatchesUnlocked(events, { markSent: true });
    if (result.failure !== null) {
      this.lastWriteError = result.failure;
      throw new Error(`把本地历史事件上传到团队仓库失败：${result.failure}`);
    }
    this.seeded = true;
    this.metaSet('seeded', '1');
    this.log.info('本地历史事件已上传到团队仓库', { events: result.pushed, blobs: result.blobs });
  }

  /* ------------------------------ 在线心跳 ----------------------------- */

  private async publishPresence(): Promise<void> {
    const row = this.presence.row();
    try {
      this.store.setPresence(row);
    } catch {
      // 本地写不进去不影响
    }
    try {
      await this.repo.upsertFile(
        `presence/${this.options.memberId}.json`,
        Buffer.from(JSON.stringify(row), 'utf8'),
        `${PRESENCE_PREFIX}${this.options.memberId}`,
      );
    } catch (error) {
      this.lastWriteError = `团队仓库状态上报失败：${(error as Error).message}`;
      this.log.warn('团队仓库状态上报失败', { error: (error as Error).message });
    }
  }

  private async pollPresenceUnlocked(): Promise<void> {
    const commits = await this.repo.listCommits({ path: 'presence', perPage: 100, page: 1 });
    const handled = new Set<string>();
    for (const commit of commits) {
      const memberId = presenceMemberFromCommit(commit.message);
      if (memberId === null || memberId === this.options.memberId) continue;
      if (handled.has(memberId)) continue;
      handled.add(memberId);
      if (this.presenceShas.get(memberId) === commit.sha) continue;
      const data = await this.repo.readFile(`presence/${memberId}.json`);
      if (data === null) continue;
      try {
        const row = JSON.parse(data.toString('utf8')) as PresenceRow;
        if (!isRecord(row) || row.memberId !== memberId || typeof row.lastSeen !== 'number') continue;
        /**
         * 在线判定不能直接用成员机器写入的 `lastSeen`：两端系统时钟可能差几分钟（实测 2 分钟），
         * 会把活着的成员误判离线。这里用 Gitee 服务端的时间：
         *   提交年龄 = 本次响应的服务端时间（Date 头）− 提交时间
         *   本机看到的最后活动 = 本机 now − 提交年龄
         * 这样 `now - lastSeen` 与两台机器的时钟都无关；重连后看到旧心跳也会正确判离线。
         */
        const localNow = this.now();
        const serverNow = commit.serverAt ?? localNow;
        const ageMs =
          typeof commit.createdAt === 'number' && Number.isFinite(commit.createdAt)
            ? Math.max(0, serverNow - commit.createdAt)
            : 0;
        this.store.setPresence({
          memberId: row.memberId,
          projectId: this.options.projectId,
          state: row.state === 'away' || row.state === 'busy' ? row.state : 'present',
          connection: row.connection === 'connected' ? 'connected' : 'disconnected',
          lastSeen: localNow - ageMs,
        });
        this.presenceShas.set(memberId, commit.sha);
      } catch {
        // 坏行跳过，下轮心跳会再写
      }
    }
  }

  /* ------------------------------ 调度辅助 ----------------------------- */

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.waitResolve = resolve;
      this.waitTimer = setTimeout(() => {
        this.waitTimer = null;
        this.waitResolve = null;
        resolve();
      }, ms);
      if (typeof this.waitTimer.unref === 'function') this.waitTimer.unref();
    });
  }

  private wake(): void {
    if (this.waitTimer !== null) clearTimeout(this.waitTimer);
    this.waitTimer = null;
    const resolve = this.waitResolve;
    this.waitResolve = null;
    resolve?.();
  }
}
