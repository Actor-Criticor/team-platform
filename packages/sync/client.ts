/**
 * 同步客户端：SSE 增量 + 断线指数退避重连 + outbox 补推 + 只拉缺失 blob。
 * 断线期间本地照常工作，事件进 outbox。
 */
import http from 'node:http';
import https from 'node:https';
import { EV } from '../protocol/events.ts';
import { createLogger, silentLogger } from '../core/log.ts';
import type { CAS, Logger, Store } from '../protocol/contracts.ts';
import type { EventLog } from './eventlog.ts';
import type { ConnectionState, Manifest, PresenceState, TeamEvent } from '../protocol/types.ts';
import { BlobSync, manifestHashes, type BlobTransport } from './blob.ts';
import { PresenceTracker } from './presence.ts';
import { LamportClock } from '../platform/clock.ts';

export type SyncClientOptions = {
  hubUrl: string;
  projectId: string;
  nodeId: string;
  memberId: string;
  store: Store;
  eventLog: EventLog;
  cas: CAS;
  log?: Logger;
  /** 重连退避上限，默认 30s（架构要求 1s→…→30s） */
  maxBackoffMs?: number;
  /** 起步退避，默认 1s；测试可调小 */
  baseBackoffMs?: number;
  heartbeatMs?: number;
  pullLimit?: number;
  /** 测试用：跳过真实等待 */
  now?: () => number;
};

export class SyncClient {
  private options: Required<Omit<SyncClientOptions, 'log' | 'now'>> & { log: Logger; now: () => number };
  private state: ConnectionState = 'disconnected';
  private cursorValue = 0;
  private backoffMs: number;
  private running = false;
  private sseRequest: http.ClientRequest | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private loopPromise: Promise<void> | null = null;
  private listeners = new Set<(event: TeamEvent) => void>();
  private blobSync: BlobSync;
  private presence: PresenceTracker;
  private lastError: string | null = null;
  private reconnectCount = 0;
  /** 事件先到、blob 后到：登记待补清单，按退避重试。 */
  private pendingManifests = new Map<string, string>();
  /** 本次进程是否已经把本地历史补推给 Hub（每进程一次） */
  private historyBackfilled = false;

  constructor(options: SyncClientOptions) {
    this.options = {
      hubUrl: options.hubUrl.replace(/\/+$/, ''),
      projectId: options.projectId,
      nodeId: options.nodeId,
      memberId: options.memberId,
      store: options.store,
      eventLog: options.eventLog,
      cas: options.cas,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      baseBackoffMs: options.baseBackoffMs ?? 1_000,
      heartbeatMs: options.heartbeatMs ?? 10_000,
      pullLimit: options.pullLimit ?? 200,
      log: options.log ?? silentLogger(),
      now: options.now ?? Date.now,
    };
    this.backoffMs = this.options.baseBackoffMs;
    this.cursorValue = options.store.getCursor(options.projectId);
    this.blobSync = new BlobSync({ cas: options.cas, transport: this.transport() });
    this.presence = new PresenceTracker({
      projectId: options.projectId,
      memberId: options.memberId,
      heartbeatMs: this.options.heartbeatMs,
      now: options.now,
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

  status(): {
    connection: ConnectionState;
    cursor: number;
    outbox: number;
    hubUrl: string;
    backoffMs: number;
    reconnects: number;
    lastError: string | null;
  } {
    return {
      connection: this.state,
      cursor: this.cursorValue,
      outbox: this.options.store.outboxCount(),
      hubUrl: this.options.hubUrl,
      backoffMs: this.backoffMs,
      reconnects: this.reconnectCount,
      lastError: this.lastError,
    };
  }

  onEvent(listener: (event: TeamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setPresence(state: PresenceState): void {
    this.presence.setState(state);
    void this.publishPresence();
  }

  /** 启动同步循环；立即返回，连接在后台建立。 */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.options.eventLog.restore?.(this.options.projectId);
    this.loopPromise = this.loop();
  }

  /** 等到首次连接成功或超时（测试与命令行启动时用）。 */
  async waitConnected(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.state === 'connected') return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.state === 'connected';
  }

  async stop(): Promise<void> {
    this.running = false;
    this.destroySse();
    this.stopHeartbeat();
    try {
      this.sseRequest?.destroy();
    } catch {
      // 已销毁
    }
    if (this.loopPromise !== null) {
      // 等循环真正退出，避免库关掉之后还有一次补拉在跑
      await Promise.race([this.loopPromise, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    }
    this.setConnection('disconnected');
  }

  /** 推 outbox：先补快照 blob，再推事件（顺序不能反）。 */
  async pushOutbox(): Promise<{ pushed: number; blobs: number }> {
    if (!this.running) return { pushed: 0, blobs: 0 };
    const events = this.options.eventLog.outbox?.(200) ?? [];
    if (events.length === 0) return { pushed: 0, blobs: 0 };
    const blobs = await this.pushSnapshotBlobs(events);
    if (!this.running) return { pushed: 0, blobs };
    const result = await this.postJson('/relay/events', { events });
    if (result === null || !this.running) return { pushed: 0, blobs };
    // 只标记 Hub 真正收下的事件：被校验拒绝的留在 outbox，别假装已送达
    const acceptedIds = Array.isArray(result.acceptedIds) ? (result.acceptedIds as string[]) : null;
    const done = acceptedIds === null ? events.map((event) => event.eventId) : events.filter((event) => acceptedIds.includes(event.eventId)).map((event) => event.eventId);
    const rejected = Array.isArray(result.rejected) ? (result.rejected as { eventId: string | null; errors: string[] }[]) : [];
    for (const item of rejected) {
      this.options.log.warn('Hub 拒绝事件', { eventId: item.eventId, errors: item.errors });
    }
    if (done.length > 0) this.options.eventLog.markSent?.(done);
    return { pushed: done.length, blobs };
  }

  /**
   * 把本地历史事件与快照 blob 补推给 Hub。
   *
   * 场景：Hub 重启后事件丢失，或本节点比 Hub 存在的更久；不补推的话，
   * 新加入的节点只会看到一个"空项目"（成员、基线、历史全缺）。
   * 每个进程只做一次；Hub 按 eventId 去重，成本主要在一次性 blob 上传。
   */
  private async backfillHistory(): Promise<{ events: number; blobs: number }> {
    if (this.historyBackfilled) return { events: 0, blobs: 0 };
    this.historyBackfilled = true;
    const local = this.options.eventLog.list(this.options.projectId, 5000);
    if (local.length === 0) return { events: 0, blobs: 0 };
    let blobs = 0;
    try {
      blobs = await this.pushSnapshotBlobs(local);
    } catch (error) {
      this.options.log.warn('补推历史 blob 失败', { error: (error as Error).message });
    }
    let pushed = 0;
    for (let index = 0; index < local.length; index += 100) {
      const batch = local.slice(index, index + 100);
      const result = await this.postJson('/relay/events', { events: batch });
      if (result === null) break;
      pushed += batch.length;
    }
    if (pushed > 0) this.options.log.info('已向 Hub 补推历史事件', { events: pushed, blobs });
    return { events: pushed, blobs };
  }

  /** 补拉：从游标处增量拉，边界层允许重复（幂等去重）。 */
  async pullOnce(): Promise<{ pulled: number }> {
    let pulled = 0;
    if (!this.running) return { pulled };
    for (let page = 0; page < 50; page += 1) {
      const since = Math.max(0, this.cursorValue - 1);
      const data = await this.getJson(
        `/relay/events?projectId=${encodeURIComponent(this.options.projectId)}&since=${since}&limit=${this.options.pullLimit}`,
      );
      if (data === null || !this.running) break;
      const events = Array.isArray(data.events) ? (data.events as TeamEvent[]) : [];
      for (const event of events) {
        if (this.handleEvent(event)) pulled += 1;
      }
      if (events.length < this.options.pullLimit) break;
    }
    if (!this.running) return { pulled };
    this.options.store.setCursor(this.options.projectId, this.cursorValue);
    await this.retryPending('补拉后');
    return { pulled };
  }

  /** 订阅远端事件后，调用方常用它判断「是否需要 materialize 到工作副本」。 */
  latestRemoteLamport(): number {
    return this.cursorValue;
  }

  /* ------------------------------ 内部 ----------------------------- */

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.connectOnce();
      } catch (error) {
        this.lastError = (error as Error).message;
        this.options.log.warn('同步连接失败', { error: this.lastError, backoffMs: this.backoffMs });
      }
      if (!this.running) break;
      this.setConnection('disconnected');
      this.reconnectCount += 1;
      const wait = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  private connectOnce(): Promise<void> {
    const url = new URL('/relay/stream', this.options.hubUrl);
    url.searchParams.set('projectId', this.options.projectId);
    url.searchParams.set('memberId', this.options.memberId);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise<void>((resolve) => {
      const request = client.get(
        url,
        { headers: { accept: 'text/event-stream', 'cache-control': 'no-cache' } },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            this.lastError = `SSE 状态码 ${response.statusCode}`;
            resolve();
            return;
          }
          this.backoffMs = this.options.baseBackoffMs;
          this.setConnection('connected');
          this.startHeartbeat();
          // 先把本地历史补推给 Hub（Hub 按 eventId 去重），再推新事件、拉增量
          void this.backfillHistory()
            .then(() => this.pushOutbox())
            .catch((error: unknown) => {
              this.options.log.warn('补推历史失败', { error: (error as Error).message });
            });
          void this.pullOnce().catch((error: unknown) => {
            this.options.log.warn('补拉失败', { error: (error as Error).message });
          });

          response.setEncoding('utf8');
          let buffer = '';
          response.on('data', (chunk: string) => {
            buffer += chunk;
            let index = buffer.indexOf('\n\n');
            while (index >= 0) {
              const frame = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              this.consumeFrame(frame);
              index = buffer.indexOf('\n\n');
            }
          });
          response.on('end', () => {
            this.stopHeartbeat();
            resolve();
          });
          response.on('error', () => {
            this.stopHeartbeat();
            resolve();
          });
        },
      );
      this.sseRequest = request;
      request.on('error', (error) => {
        this.lastError = error.message;
        resolve();
      });
      request.setTimeout(0);
    });
  }

  private consumeFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const text = dataLines.join('\n');
    try {
      const event = JSON.parse(text) as TeamEvent;
      this.handleEvent(event);
    } catch (error) {
      this.options.log.warn('SSE 事件解析失败', { error: (error as Error).message });
    }
  }

  /** 处理一条事件；返回是否为新增。 */
  handleEvent(event: TeamEvent): boolean {
    let isNew = false;
    try {
      isNew = this.options.eventLog.appendRemote(event);
    } catch (error) {
      this.options.log.warn('事件落库失败', { eventId: event.eventId, error: (error as Error).message });
      return false;
    }
    if (event.lamport > this.cursorValue) {
      this.cursorValue = event.lamport;
      this.options.store.setCursor(this.options.projectId, this.cursorValue);
    }
    if (!isNew) return false;
    if (event.type === EV.SNAPSHOT_CREATED) {
      void this.pullSnapshot(event).catch((error: unknown) => {
        this.options.log.warn('拉取快照失败', { error: (error as Error).message });
      });
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.options.log.error('事件监听器抛错', { error: (error as Error).message });
      }
    }
    return true;
  }

  /** 事件到达后拉清单与缺失内容（只拉缺失块）。 */
  private async pullSnapshot(event: TeamEvent): Promise<void> {
    const payload = (event.payload ?? {}) as { snapshotId?: string; manifestHash?: string };
    if (typeof payload.snapshotId !== 'string' || typeof payload.manifestHash !== 'string') return;
    if (this.options.store.getSnapshot(this.options.projectId, payload.snapshotId) !== null) return;
    const data = await this.getBuffer(`/relay/blob/${payload.manifestHash}`);
    if (data === null) {
      // 事件可能先于 blob 到达 Hub：登记后按退避重试，别把快照永久漏掉
      this.options.log.warn('远端缺清单 blob，稍后重试', { snapshotId: payload.snapshotId });
      this.rememberPending(payload.snapshotId, payload.manifestHash);
      return;
    }
    this.pendingManifests.delete(payload.snapshotId);
    this.storeManifest(payload.snapshotId, data);
    const manifest = JSON.parse(data.toString('utf8')) as Manifest;
    await this.blobSync.pull(manifestHashes(manifest));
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
    this.options.store.putSnapshot(this.options.projectId, { ...manifest, snapshotId: manifest.snapshotId ?? snapshotId });
  }

  /** 待补清单：snapshotId -> manifestHash。 */
  private rememberPending(snapshotId: string, manifestHash: string): void {
    if (this.pendingManifests.has(snapshotId)) return;
    this.pendingManifests.set(snapshotId, manifestHash);
    const delays = [800, 2_000, 5_000];
    delays.forEach((delay, index) => {
      const timer = setTimeout(() => {
        void this.retryPending('退避重试');
      }, delay * (index + 1));
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  /** 重试所有缺清单的快照（心跳、重连、补拉时都会调）。 */
  async retryPending(reason: string): Promise<number> {
    if (!this.running) return 0;
    if (this.pendingManifests.size === 0) return 0;
    let recovered = 0;
    for (const [snapshotId, manifestHash] of Array.from(this.pendingManifests.entries())) {
      if (this.options.store.getSnapshot(this.options.projectId, snapshotId) !== null) {
        this.pendingManifests.delete(snapshotId);
        continue;
      }
      const data = await this.getBuffer(`/relay/blob/${manifestHash}`);      if (data === null) continue;
      this.pendingManifests.delete(snapshotId);
      this.storeManifest(snapshotId, data);
      const manifest = JSON.parse(data.toString('utf8')) as Manifest;
      await this.blobSync.pull(manifestHashes(manifest));
      recovered += 1;
      this.options.log.info('补齐快照清单', { snapshotId, reason });
    }
    return recovered;
  }

  /** 推送事件里附带的内容（快照清单、待审批暂存清单、冲突提交内容）。 */
  private async pushSnapshotBlobs(events: TeamEvent[]): Promise<number> {
    let pushed = 0;
    for (const event of events) {
      for (const manifest of manifestsInEvent(event, this.options.store, this.options.projectId)) {
        const hash = this.options.cas.putManifest(manifest);
        const result = await this.blobSync.push([hash, ...manifestHashes(manifest)]);
        pushed += result.pushed;
      }
    }
    return pushed;
  }

  /** 确保本机有这些内容（裁决别人的提交前调用）。 */
  async ensureBlobs(hashes: string[]): Promise<string[]> {
    if (hashes.length === 0) return [];
    const result = await this.blobSync.pull(hashes);
    return result.failed;
  }

  private setConnection(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.presence.setConnection(next);
    this.options.log.info('连接状态变化', { connection: next });
    void this.publishPresence();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.presence.heartbeat();
      void this.publishPresence();
      // 顺便拉一次全队在場状态：成员列表的"在线/离线"依赖它
      void this.pullPresence();
      void this.retryPending('心跳');
      // 上一次推送可能因瞬时抖动失败，心跳里补推一次，避免事件卡在 outbox 等下次重连
      void this.pushOutbox().catch((error: unknown) => {
        this.options.log.warn('心跳补推失败', { error: (error as Error).message });
      });
    }, this.options.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
    void this.publishPresence();
    void this.pullPresence();
  }

  /**
   * 从 Hub 拉一次全队在场状态，写进本地库。
   * 没有这一步，成员列表只会看到自己 —— 别人永远是"离线"。
   */
  private async pullPresence(): Promise<void> {
    try {
      const data = await this.getJson(
        `/relay/presence?projectId=${encodeURIComponent(this.options.projectId)}`,
      );
      const rows = Array.isArray(data?.presence) ? (data!.presence as Record<string, unknown>[]) : [];
      for (const row of rows) {
        if (typeof row?.memberId !== 'string') continue;
        this.options.store.setPresence({
          memberId: row.memberId,
          projectId: this.options.projectId,
          state: (row.state as PresenceState) ?? 'present',
          connection: (row.connection as ConnectionState) ?? 'disconnected',
          lastSeen: typeof row.lastSeen === 'number' ? row.lastSeen : 0,
        });
      }
    } catch {
      // 拉不到就沿用旧数据，不影响主流程
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private destroySse(): void {
    try {
      this.sseRequest?.destroy();
    } catch {
      // 已销毁
    }
    this.sseRequest = null;
  }

  private async publishPresence(): Promise<void> {
    const row = this.presence.row();
    try {
      this.options.store.setPresence(row);
    } catch (error) {
      this.options.log.debug('本地在场写入失败', { error: (error as Error).message });
    }
    await this.postJson('/relay/presence', row);
  }

  /* ---------------------------- HTTP 辅助 --------------------------- */

  private requestOptions(pathname: string): { url: URL; client: typeof http | typeof https } {
    const url = new URL(pathname, this.options.hubUrl);
    return { url, client: url.protocol === 'https:' ? https : http };
  }

  private async postJson(pathname: string, body: unknown): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const { url, client } = this.requestOptions(pathname);
      const text = JSON.stringify(body);
      const request = client.request(
        url,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
          timeout: 10_000,
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode === 200 ? { ok: true } : null));
        },
      );
      request.on('error', () => resolve(null));
      request.on('timeout', () => {
        request.destroy();
        resolve(null);
      });
      request.end(text);
    });
  }

  private async getJson(pathname: string): Promise<Record<string, unknown> | null> {
    const data = await this.getBuffer(pathname);
    if (data === null) return null;
    try {
      return JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async getBuffer(pathname: string): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const { url, client } = this.requestOptions(pathname);
      const request = client.get(url, { timeout: 10_000 }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', () => resolve(null));
      });
      request.on('error', () => resolve(null));
      request.on('timeout', () => {
        request.destroy();
        resolve(null);
      });
    });
  }

  /* ------------------------------ 通道实现 --------------------------- */

  private transport(): BlobTransport {
    return {
      putBlob: async (hash, data) => {
        await new Promise<void>((resolve) => {
          const { url, client } = this.requestOptions(`/relay/blob/${hash}`);
          const request = client.request(
            url,
            {
              method: 'POST',
              headers: { 'content-type': 'application/octet-stream', 'content-length': data.length },
              timeout: 20_000,
            },
            (response) => {
              response.resume();
              response.on('end', () => resolve());
            },
          );
          request.on('error', () => resolve());
          request.on('timeout', () => {
            request.destroy();
            resolve();
          });
          request.end(data);
        });
      },
      getBlob: async (hash) => this.getBuffer(`/relay/blob/${hash}`),
      hasBlobs: async (hashes) => {
        if (hashes.length === 0) return [];
        const data = await this.getJson(`/relay/blobs?hashes=${hashes.join(',')}`);
        const have = data?.have;
        return Array.isArray(have) ? (have as string[]) : [];
      },
    };
  }
}

/** 供外部拿到一个新的时钟实例（teamd 组装时用）。 */
export function createClock(nodeId: string, initial = 0): LamportClock {
  return new LamportClock(nodeId, initial);
}

/**
 * 事件里附带的内容清单：
 * snapshot.created 从本地库取；submit.requested / conflict.detected 的清单在 payload 里。
 */
export function manifestsInEvent(event: TeamEvent, store: Store, projectId: string): Manifest[] {
  const payload = (event.payload ?? {}) as { snapshotId?: string; staged?: Manifest; mine?: Manifest };
  const out: Manifest[] = [];
  if (event.type === EV.SNAPSHOT_CREATED && typeof payload.snapshotId === 'string') {
    const manifest = store.getSnapshot(projectId, payload.snapshotId);
    if (manifest !== null) out.push(manifest);
  }
  if (payload.staged !== undefined && payload.staged !== null && typeof payload.staged === 'object') {
    out.push(payload.staged);
  }
  if (payload.mine !== undefined && payload.mine !== null && typeof payload.mine === 'object') {
    out.push(payload.mine);
  }
  return out;
}
