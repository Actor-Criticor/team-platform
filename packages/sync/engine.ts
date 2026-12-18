/**
 * 同步引擎的最小公共形状：旧 Hub 兼容通道（SyncClient）与团队仓库（CloudSyncClient）都实现它。
 * teamd 只依赖这个形状，不关心事件是从 SSE 还是从私有仓库信箱来的。
 */
import type { ConnectionState, PresenceState, TeamEvent } from '../protocol/types.ts';

export type SyncStatus = {
  mode?: 'hub' | 'cloud';
  connection: ConnectionState;
  cursor: number;
  outbox: number;
  hubUrl?: string;
  cloud?: { provider: string; owner: string; repo: string; branch?: string };
  backoffMs?: number;
  reconnects?: number;
  lastError?: string | null;
};

export type SyncEngine = {
  readonly connection: ConnectionState;
  readonly cursor: number;
  readonly presenceState: PresenceState;
  status(): SyncStatus;
  onEvent(listener: (event: TeamEvent) => void): () => void;
  setPresence(state: PresenceState): void;
  start(): Promise<void>;
  waitConnected(timeoutMs?: number): Promise<boolean>;
  stop(): Promise<void>;
  pushOutbox(): Promise<{ pushed: number; blobs: number }>;
  pullOnce(): Promise<{ pulled: number }>;
  ensureBlobs(hashes: string[]): Promise<string[]>;
};
