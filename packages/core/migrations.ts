/**
 * SQLite schema 迁移。只增不改；版本记在 PRAGMA user_version。
 * 表清单与《架构.md》6.3 一致。
 */
import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 2;

const DDL_V1 = `
CREATE TABLE IF NOT EXISTS identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  nodeId TEXT NOT NULL,
  memberId TEXT NOT NULL,
  publicKey TEXT NOT NULL,
  privateKey TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  projectId TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  leaderId TEXT NOT NULL,
  inviteSecret TEXT NOT NULL,
  hubUrls TEXT NOT NULL,
  settings TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  projectId TEXT NOT NULL,
  memberId TEXT NOT NULL,
  displayName TEXT NOT NULL,
  role TEXT NOT NULL,
  deviceName TEXT NOT NULL,
  publicKey TEXT NOT NULL,
  joinedAt INTEGER NOT NULL,
  leftAt INTEGER,
  status TEXT NOT NULL,
  PRIMARY KEY (projectId, memberId)
);

CREATE TABLE IF NOT EXISTS events (
  eventId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  lamport INTEGER NOT NULL,
  origin TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL,
  refs TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  prevHash TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_order ON events (projectId, lamport, origin);
CREATE INDEX IF NOT EXISTS idx_events_type ON events (projectId, type);

CREATE TABLE IF NOT EXISTS snapshots (
  projectId TEXT NOT NULL,
  snapshotId TEXT NOT NULL,
  seq INTEGER NOT NULL,
  parent TEXT,
  author TEXT NOT NULL,
  message TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (projectId, snapshotId)
);
CREATE INDEX IF NOT EXISTS idx_snapshots_seq ON snapshots (projectId, seq);

CREATE TABLE IF NOT EXISTS snapshot_files (
  projectId TEXT NOT NULL,
  snapshotId TEXT NOT NULL,
  path TEXT NOT NULL,
  pathKey TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mode TEXT NOT NULL,
  PRIMARY KEY (projectId, snapshotId, pathKey)
);

CREATE TABLE IF NOT EXISTS workstate (
  projectId TEXT NOT NULL,
  path TEXT NOT NULL,
  pathKey TEXT NOT NULL,
  hash TEXT,
  size INTEGER,
  baseHash TEXT,
  baseSize INTEGER,
  status TEXT NOT NULL,
  changedAt INTEGER NOT NULL,
  PRIMARY KEY (projectId, pathKey)
);

CREATE TABLE IF NOT EXISTS submissions (
  submissionId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  author TEXT NOT NULL,
  memberId TEXT NOT NULL,
  paths TEXT NOT NULL,
  message TEXT NOT NULL,
  reviewers TEXT NOT NULL,
  status TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  decidedAt INTEGER,
  decidedBy TEXT,
  reason TEXT,
  baseSnapshotId TEXT,
  snapshotId TEXT,
  staged TEXT
);
CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions (projectId, status, createdAt);

CREATE TABLE IF NOT EXISTS conflicts (
  conflictId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  submissionId TEXT NOT NULL,
  paths TEXT NOT NULL,
  stewardId TEXT,
  status TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  resolvedAt INTEGER,
  resolution TEXT,
  resolvedBy TEXT
);
CREATE INDEX IF NOT EXISTS idx_conflicts_status ON conflicts (projectId, status);

CREATE TABLE IF NOT EXISTS ledger (
  entryId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  refs TEXT NOT NULL,
  author TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  supersedes TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_time ON ledger (projectId, createdAt);

CREATE TABLE IF NOT EXISTS runs (
  runId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  command TEXT NOT NULL,
  codeFingerprint TEXT NOT NULL,
  snapshotId TEXT,
  env TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  endedAt INTEGER,
  exitCode INTEGER,
  outputHash TEXT,
  artifacts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_time ON runs (projectId, startedAt);

CREATE TABLE IF NOT EXISTS sync_cursor (
  projectId TEXT PRIMARY KEY,
  lamport INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS presence (
  memberId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  state TEXT NOT NULL,
  connection TEXT NOT NULL,
  lastSeen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  eventId TEXT PRIMARY KEY,
  enqueuedAt INTEGER NOT NULL,
  sentAt INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox (sentAt);

-- 内部簿记（当前基线快照、上次拉取时间等），不属于业务表
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function migrate(db: DatabaseSync): { from: number; to: number } {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const from = Number(row?.user_version ?? 0);
  if (from >= SCHEMA_VERSION) return { from, to: from };
  db.exec('BEGIN');
  try {
    if (from < 1) db.exec(DDL_V1);
    // v2：团队仓库配置（令牌等敏感字段不进业务事件，只存本机 project 表）
    if (from < 2) db.exec('ALTER TABLE projects ADD COLUMN cloud TEXT');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { from, to: SCHEMA_VERSION };
}
