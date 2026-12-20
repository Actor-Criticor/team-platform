/**
 * SQLite 存储层（node:sqlite DatabaseSync）。
 * 事件幂等：eventId 主键 + INSERT OR IGNORE。
 * 排序：一律 (lamport, origin)，永不用 createdAt 排序。
 */
import { DatabaseSync } from 'node:sqlite';
import { migrate } from './migrations.ts';
import { createLogger, silentLogger } from './log.ts';
import type { Logger, Store, IdentityRow } from '../protocol/contracts.ts';
import type {
  CloudSettings,
  Conflict,
  LedgerEntry,
  Manifest,
  Member,
  PresenceRow,
  Project,
  ProjectSettings,
  RunRecord,
  Submission,
  SubmissionStatus,
  TeamEvent,
  WorkEntry,
} from '../protocol/types.ts';

const DEFAULT_SETTINGS: ProjectSettings = {
  approvalDirs: [],
  stewards: [],
  snapshotIntervalMs: 10 * 60 * 1000,
  previewEnabled: false,
};

function parse<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

type StoreOptions = { log?: Logger; fileMustExist?: boolean };

export class SqliteStore implements Store {
  private db: DatabaseSync;
  private log: Logger;
  private path: string;

  constructor(dbPath: string, options: StoreOptions = {}) {
    this.path = dbPath;
    this.log = options.log ?? silentLogger();
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    const result = migrate(this.db);
    if (result.to !== result.from) {
      this.log.info('schema migrated', { from: result.from, to: result.to });
    }
  }

  get dbPath(): string {
    return this.path;
  }

  private tx<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /* ------------------------------- 事件 ------------------------------- */

  appendEvent(e: TeamEvent): void {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO events
         (eventId, projectId, lamport, origin, type, actor, payload, refs, createdAt, prevHash)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        e.eventId,
        e.projectId,
        e.lamport,
        e.origin,
        e.type,
        JSON.stringify(e.actor),
        JSON.stringify(e.payload ?? null),
        JSON.stringify(e.refs ?? []),
        e.createdAt,
        e.prevHash,
      );
    if (Number(result.changes) === 0) {
      this.log.debug('event ignored (duplicate)', { eventId: e.eventId });
    }
  }

  eventsSince(projectId: string, lamport: number, limit: number): TeamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM events WHERE projectId = ? AND lamport > ?
         ORDER BY lamport ASC, origin ASC, eventId ASC LIMIT ?`,
      )
      .all(projectId, Math.floor(lamport), Math.max(1, Math.floor(limit)));
    return rows.map(rowToEvent);
  }

  maxLamport(projectId: string): number {
    const row = this.db
      .prepare('SELECT MAX(lamport) AS value FROM events WHERE projectId = ?')
      .get(projectId) as { value?: number | null } | undefined;
    return Number(row?.value ?? 0);
  }

  latestEvents(projectId: string, limit: number): TeamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM events WHERE projectId = ?
         ORDER BY lamport DESC, origin DESC LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.floor(limit)));
    return rows.map(rowToEvent).reverse();
  }

  eventCount(projectId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS value FROM events WHERE projectId = ?')
      .get(projectId) as { value?: number } | undefined;
    return Number(row?.value ?? 0);
  }

  /** 某 origin 的最后一条事件哈希，用于本地事件哈希链。 */
  lastEventHashByOrigin(projectId: string, origin: string): string | null {
    const row = this.db
      .prepare(
        `SELECT eventId FROM events WHERE projectId = ? AND origin = ?
         ORDER BY lamport DESC LIMIT 1`,
      )
      .get(projectId, origin) as { eventId?: string } | undefined;
    return row?.eventId ?? null;
  }

  /** 最后一条事件哈希（任意 origin），用于展示链路。 */
  lastEventHash(projectId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT eventId FROM events WHERE projectId = ?
         ORDER BY lamport DESC, origin DESC LIMIT 1`,
      )
      .get(projectId) as { eventId?: string } | undefined;
    return row?.eventId ?? null;
  }

  /* ------------------------------ 快照 ------------------------------- */

  putSnapshot(projectId: string, m: Manifest): void {
    const snapshotId = m.snapshotId;
    if (snapshotId === null) throw new Error('putSnapshot 需要已封口的清单（snapshotId 非空）');
    const existing = this.getSnapshot(projectId, snapshotId);
    if (existing !== null) return; // 幂等
    this.tx(() => {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS value FROM snapshots WHERE projectId = ?')
        .get(projectId) as { value?: number } | undefined;
      const seq = Number(seqRow?.value ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO snapshots (projectId, snapshotId, seq, parent, author, message, createdAt)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run(projectId, snapshotId, seq, m.parent, m.author, m.message, m.createdAt);
      const insertFile = this.db.prepare(
        `INSERT INTO snapshot_files (projectId, snapshotId, path, pathKey, hash, size, mode)
         VALUES (?,?,?,?,?,?,?)`,
      );
      for (const relPath of Object.keys(m.files)) {
        const entry = m.files[relPath]!;
        insertFile.run(
          projectId,
          snapshotId,
          relPath,
          relPath.toLowerCase(),
          entry.hash,
          entry.size,
          entry.mode,
        );
      }
    });
  }

  getSnapshot(projectId: string, snapshotId: string): Manifest | null {
    const row = this.db
      .prepare('SELECT * FROM snapshots WHERE projectId = ? AND snapshotId = ?')
      .get(projectId, snapshotId) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const files: Record<string, { hash: string; size: number; mode: string }> = {};
    const fileRows = this.db
      .prepare('SELECT path, hash, size, mode FROM snapshot_files WHERE projectId = ? AND snapshotId = ?')
      .all(projectId, snapshotId) as Record<string, unknown>[];
    for (const file of fileRows) {
      files[String(file.path)] = {
        hash: String(file.hash),
        size: Number(file.size),
        mode: String(file.mode),
      };
    }
    return {
      snapshotId,
      parent: (row.parent as string | null) ?? null,
      author: String(row.author),
      message: String(row.message),
      createdAt: Number(row.createdAt),
      files,
    };
  }

  /**
   * 主干头快照：没有子快照的那个叶子。
   *
   * 不能按插入顺序（seq）取最新：加入快路径会**先拉最新快照、再后台补历史快照**，
   * 历史快照后插入会导致 seq 更大；按 seq 取会把旧快照误当成主干头，
   * 新成员落地文件、基线、审批合并都会拿错版本。
   * 链不完整时可能出现多个叶子，用 createdAt 兜底（同一时刻再比 seq）。
   */
  latestSnapshot(projectId: string): Manifest | null {
    const row = this.db
      .prepare(
        `SELECT s.snapshotId FROM snapshots s
         WHERE s.projectId = ?
           AND NOT EXISTS (
             SELECT 1 FROM snapshots c WHERE c.projectId = s.projectId AND c.parent = s.snapshotId
           )
         ORDER BY s.createdAt DESC, s.seq DESC LIMIT 1`,
      )
      .get(projectId) as { snapshotId?: string } | undefined;
    if (row?.snapshotId === undefined) return null;
    return this.getSnapshot(projectId, row.snapshotId);
  }

  listSnapshots(projectId: string, limit: number): Manifest[] {
    const rows = this.db
      .prepare('SELECT snapshotId FROM snapshots WHERE projectId = ? ORDER BY createdAt DESC, seq DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.floor(limit))) as { snapshotId: string }[];
    return rows
      .map((row) => this.getSnapshot(projectId, row.snapshotId))
      .filter((m): m is Manifest => m !== null);
  }

  /* ----------------------------- 工作副本 ----------------------------- */

  getWorkstate(projectId: string): WorkEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM workstate WHERE projectId = ? ORDER BY pathKey ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((row) => ({
      path: String(row.path),
      hash: (row.hash as string | null) ?? null,
      size: row.size === null ? null : Number(row.size),
      baseHash: (row.baseHash as string | null) ?? null,
      baseSize: row.baseSize === null ? null : Number(row.baseSize),
      status: row.status as WorkEntry['status'],
      changedAt: Number(row.changedAt),
    }));
  }

  upsertWorkEntry(projectId: string, entry: WorkEntry): void {
    this.db
      .prepare(
        `INSERT INTO workstate (projectId, path, pathKey, hash, size, baseHash, baseSize, status, changedAt)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(projectId, pathKey) DO UPDATE SET
           path = excluded.path, hash = excluded.hash, size = excluded.size,
           baseHash = excluded.baseHash, baseSize = excluded.baseSize,
           status = excluded.status, changedAt = excluded.changedAt`,
      )
      .run(
        projectId,
        entry.path,
        entry.path.toLowerCase(),
        entry.hash,
        entry.size,
        entry.baseHash,
        entry.baseSize,
        entry.status,
        entry.changedAt,
      );
  }

  deleteWorkEntry(projectId: string, path: string): void {
    this.db.prepare('DELETE FROM workstate WHERE projectId = ? AND pathKey = ?').run(
      projectId,
      path.toLowerCase(),
    );
  }

  clearWorkstate(projectId: string): void {
    this.db.prepare('DELETE FROM workstate WHERE projectId = ?').run(projectId);
  }

  /* ------------------------------ 提交 ------------------------------- */

  putSubmission(s: Submission): void {
    this.db
      .prepare(
        `INSERT INTO submissions
         (submissionId, projectId, author, memberId, paths, message, reviewers, status,
          createdAt, decidedAt, decidedBy, reason, baseSnapshotId, snapshotId, staged)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.submissionId,
        s.projectId,
        s.author,
        s.memberId,
        JSON.stringify(s.paths),
        s.message,
        JSON.stringify(s.reviewers),
        s.status,
        s.createdAt,
        s.decidedAt,
        s.decidedBy,
        s.reason,
        s.baseSnapshotId,
        s.snapshotId,
        s.staged === null ? null : JSON.stringify(s.staged),
      );
  }

  updateSubmission(s: Submission): void {
    this.db
      .prepare(
        `UPDATE submissions SET status = ?, decidedAt = ?, decidedBy = ?, reason = ?,
         snapshotId = ?, staged = ? WHERE submissionId = ?`,
      )
      .run(
        s.status,
        s.decidedAt,
        s.decidedBy,
        s.reason,
        s.snapshotId,
        s.staged === null ? null : JSON.stringify(s.staged),
        s.submissionId,
      );
  }

  getSubmission(submissionId: string): Submission | null {
    const row = this.db
      .prepare('SELECT * FROM submissions WHERE submissionId = ?')
      .get(submissionId) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToSubmission(row);
  }

  listSubmissions(projectId: string, status?: SubmissionStatus): Submission[] {
    const rows =
      status === undefined
        ? (this.db
            .prepare('SELECT * FROM submissions WHERE projectId = ? ORDER BY createdAt ASC')
            .all(projectId) as Record<string, unknown>[])
        : (this.db
            .prepare(
              'SELECT * FROM submissions WHERE projectId = ? AND status = ? ORDER BY createdAt ASC',
            )
            .all(projectId, status) as Record<string, unknown>[]);
    return rows.map(rowToSubmission);
  }

  /* ------------------------------ 冲突 ------------------------------- */

  putConflict(c: Conflict): void {
    this.db
      .prepare(
        `INSERT INTO conflicts
         (conflictId, projectId, submissionId, paths, stewardId, status, createdAt, resolvedAt, resolution, resolvedBy)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        c.conflictId,
        c.projectId,
        c.submissionId,
        JSON.stringify(c.paths),
        c.stewardId,
        c.status,
        c.createdAt,
        c.resolvedAt,
        c.resolution,
        c.resolvedBy,
      );
  }

  updateConflict(c: Conflict): void {
    this.db
      .prepare(
        'UPDATE conflicts SET status = ?, resolvedAt = ?, resolution = ?, resolvedBy = ? WHERE conflictId = ?',
      )
      .run(c.status, c.resolvedAt, c.resolution, c.resolvedBy, c.conflictId);
  }

  getConflict(conflictId: string): Conflict | null {
    const row = this.db
      .prepare('SELECT * FROM conflicts WHERE conflictId = ?')
      .get(conflictId) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToConflict(row);
  }

  listConflicts(projectId: string, status?: 'open' | 'resolved'): Conflict[] {
    const rows =
      status === undefined
        ? (this.db
            .prepare('SELECT * FROM conflicts WHERE projectId = ? ORDER BY createdAt ASC')
            .all(projectId) as Record<string, unknown>[])
        : (this.db
            .prepare('SELECT * FROM conflicts WHERE projectId = ? AND status = ? ORDER BY createdAt ASC')
            .all(projectId, status) as Record<string, unknown>[]);
    return rows.map(rowToConflict);
  }

  /* ------------------------------ 台账 ------------------------------- */

  appendLedger(entry: LedgerEntry): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ledger (entryId, projectId, kind, body, refs, author, createdAt, supersedes)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        entry.entryId,
        entry.projectId,
        entry.kind,
        entry.body,
        JSON.stringify(entry.refs),
        entry.author,
        entry.createdAt,
        entry.supersedes,
      );
  }

  listLedger(projectId: string, limit = 200): LedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM ledger WHERE projectId = ? ORDER BY createdAt DESC, entryId DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.floor(limit))) as Record<string, unknown>[];
    return rows.map((row) => ({
      entryId: String(row.entryId),
      projectId: String(row.projectId),
      kind: row.kind as LedgerEntry['kind'],
      body: String(row.body),
      refs: parse<string[]>(row.refs as string, []),
      author: String(row.author),
      createdAt: Number(row.createdAt),
      supersedes: (row.supersedes as string | null) ?? null,
    }));
  }

  /* ----------------------------- 项目与成员 ---------------------------- */

  putProject(p: Project): void {
    this.db
      .prepare(
        `INSERT INTO projects (projectId, name, createdAt, leaderId, inviteSecret, hubUrls, settings, cloud)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(projectId) DO UPDATE SET name = excluded.name, leaderId = excluded.leaderId,
           inviteSecret = excluded.inviteSecret, hubUrls = excluded.hubUrls, settings = excluded.settings,
           cloud = excluded.cloud`,
      )
      .run(
        p.projectId,
        p.name,
        p.createdAt,
        p.leaderId,
        p.inviteSecret,
        JSON.stringify(p.hubUrls),
        JSON.stringify(p.settings ?? DEFAULT_SETTINGS),
        p.cloud === undefined ? null : JSON.stringify(p.cloud),
      );
  }

  getProject(projectId: string): Project | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE projectId = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return {
      projectId: String(row.projectId),
      name: String(row.name),
      createdAt: Number(row.createdAt),
      leaderId: String(row.leaderId),
      inviteSecret: String(row.inviteSecret),
      hubUrls: parse<string[]>(row.hubUrls as string, []),
      settings: parse<ProjectSettings>(row.settings as string, DEFAULT_SETTINGS),
      ...(typeof row.cloud === 'string' && row.cloud !== ''
        ? { cloud: parse<CloudSettings>(row.cloud, null as unknown as CloudSettings) }
        : {}),
    };
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT projectId FROM projects ORDER BY createdAt ASC')
      .all() as { projectId: string }[];
    return rows.map((row) => this.getProject(row.projectId)!).filter(Boolean);
  }

  updateProjectSettings(projectId: string, settings: ProjectSettings): void {
    this.db
      .prepare('UPDATE projects SET settings = ? WHERE projectId = ?')
      .run(JSON.stringify(settings), projectId);
  }

  putMember(m: Member): void {
    this.db
      .prepare(
        `INSERT INTO members
         (projectId, memberId, displayName, role, deviceName, publicKey, joinedAt, leftAt, status)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(projectId, memberId) DO UPDATE SET displayName = excluded.displayName,
           role = excluded.role, deviceName = excluded.deviceName, publicKey = excluded.publicKey,
           leftAt = excluded.leftAt, status = excluded.status`,
      )
      .run(
        m.projectId,
        m.memberId,
        m.displayName,
        m.role,
        m.deviceName,
        m.publicKey,
        m.joinedAt,
        m.leftAt,
        m.status,
      );
  }

  getMember(projectId: string, memberId: string): Member | null {
    const row = this.db
      .prepare('SELECT * FROM members WHERE projectId = ? AND memberId = ?')
      .get(projectId, memberId) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToMember(row);
  }

  listMembers(projectId: string): Member[] {
    const rows = this.db
      .prepare('SELECT * FROM members WHERE projectId = ? ORDER BY joinedAt ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map(rowToMember);
  }

  renameMember(projectId: string, memberId: string, displayName: string): void {
    this.db
      .prepare('UPDATE members SET displayName = ? WHERE projectId = ? AND memberId = ?')
      .run(displayName, projectId, memberId);
  }

  setMemberStatus(projectId: string, memberId: string, status: Member['status']): void {
    this.db
      .prepare('UPDATE members SET status = ?, leftAt = ? WHERE projectId = ? AND memberId = ?')
      .run(status, status === 'active' ? null : Date.now(), projectId, memberId);
  }

  /* ------------------------------ 身份 ------------------------------- */

  getIdentity(): IdentityRow | null {
    const row = this.db.prepare('SELECT * FROM identity WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return null;
    return {
      nodeId: String(row.nodeId),
      memberId: String(row.memberId),
      publicKey: String(row.publicKey),
      privateKey: String(row.privateKey),
      createdAt: Number(row.createdAt),
    };
  }

  setIdentity(identity: IdentityRow): void {
    this.db
      .prepare(
        `INSERT INTO identity (id, nodeId, memberId, publicKey, privateKey, createdAt)
         VALUES (1,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET nodeId = excluded.nodeId, memberId = excluded.memberId,
           publicKey = excluded.publicKey, privateKey = excluded.privateKey`,
      )
      .run(
        identity.nodeId,
        identity.memberId,
        identity.publicKey,
        identity.privateKey,
        identity.createdAt,
      );
  }

  /* ------------------------------ 游标 ------------------------------- */

  getCursor(projectId: string): number {
    const row = this.db
      .prepare('SELECT lamport FROM sync_cursor WHERE projectId = ?')
      .get(projectId) as { lamport?: number } | undefined;
    return Number(row?.lamport ?? 0);
  }

  setCursor(projectId: string, lamport: number): void {
    this.db
      .prepare(
        `INSERT INTO sync_cursor (projectId, lamport, updatedAt) VALUES (?,?,?)
         ON CONFLICT(projectId) DO UPDATE SET lamport = excluded.lamport, updatedAt = excluded.updatedAt`,
      )
      .run(projectId, Math.floor(lamport), Date.now());
  }

  /* ----------------------------- 运行记录 ----------------------------- */

  putRun(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO runs
         (runId, projectId, command, codeFingerprint, snapshotId, env, startedAt, endedAt, exitCode, outputHash, artifacts)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        run.runId,
        run.projectId,
        run.command,
        run.codeFingerprint,
        run.snapshotId,
        JSON.stringify(run.env),
        run.startedAt,
        run.endedAt,
        run.exitCode,
        run.outputHash,
        JSON.stringify(run.artifacts),
      );
  }

  listRuns(projectId: string, limit = 50): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE projectId = ? ORDER BY startedAt DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.floor(limit))) as Record<string, unknown>[];
    return rows.map((row) => ({
      runId: String(row.runId),
      projectId: String(row.projectId),
      command: String(row.command),
      codeFingerprint: String(row.codeFingerprint),
      snapshotId: (row.snapshotId as string | null) ?? null,
      env: parse(row.env as string, { runtime: '', packages: '', seed: null }),
      startedAt: Number(row.startedAt),
      endedAt: row.endedAt === null ? null : Number(row.endedAt),
      exitCode: row.exitCode === null ? null : Number(row.exitCode),
      outputHash: (row.outputHash as string | null) ?? null,
      artifacts: parse<string[]>(row.artifacts as string, []),
    }));
  }

  /* ------------------------------ 在场 ------------------------------- */

  setPresence(row: PresenceRow): void {
    this.db
      .prepare(
        `INSERT INTO presence (memberId, projectId, state, connection, lastSeen) VALUES (?,?,?,?,?)
         ON CONFLICT(memberId) DO UPDATE SET projectId = excluded.projectId, state = excluded.state,
           connection = excluded.connection, lastSeen = excluded.lastSeen`,
      )
      .run(row.memberId, row.projectId, row.state, row.connection, row.lastSeen);
  }

  listPresence(projectId: string): PresenceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM presence WHERE projectId = ?')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((row) => ({
      memberId: String(row.memberId),
      projectId: String(row.projectId),
      state: row.state as PresenceRow['state'],
      connection: row.connection as PresenceRow['connection'],
      lastSeen: Number(row.lastSeen),
    }));
  }

  /* ------------------------------ outbox ------------------------------ */

  enqueueOutbox(eventId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO outbox (eventId, enqueuedAt, sentAt) VALUES (?,?,NULL)')
      .run(eventId, Date.now());
  }

  listOutbox(limit: number): string[] {
    const rows = this.db
      .prepare('SELECT eventId FROM outbox WHERE sentAt IS NULL ORDER BY enqueuedAt ASC LIMIT ?')
      .all(Math.max(1, Math.floor(limit))) as { eventId: string }[];
    return rows.map((row) => row.eventId);
  }

  markOutboxSent(eventIds: string[]): void {
    if (eventIds.length === 0) return;
    const stmt = this.db.prepare('UPDATE outbox SET sentAt = ? WHERE eventId = ?');
    const now = Date.now();
    this.tx(() => {
      for (const eventId of eventIds) stmt.run(now, eventId);
    });
  }

  outboxCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS value FROM outbox WHERE sentAt IS NULL').get() as
      | { value?: number }
      | undefined;
    return Number(row?.value ?? 0);
  }

  getEventsByIds(eventIds: string[]): TeamEvent[] {
    if (eventIds.length === 0) return [];
    const placeholders = eventIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE eventId IN (${placeholders}) ORDER BY lamport ASC, origin ASC`)
      .all(...eventIds) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  /* ----------------------------- 内部簿记 ----------------------------- */

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // 已关闭时忽略
    }
  }
}

/* ------------------------------ 行映射 ------------------------------ */

function rowToEvent(row: Record<string, unknown>): TeamEvent {
  return {
    eventId: String(row.eventId),
    projectId: String(row.projectId),
    lamport: Number(row.lamport),
    origin: String(row.origin),
    type: String(row.type),
    actor: parse(row.actor as string, { kind: 'system', memberId: null, agentId: null }),
    payload: parse(row.payload as string, null),
    refs: parse<string[]>(row.refs as string, []),
    createdAt: Number(row.createdAt),
    prevHash: (row.prevHash as string | null) ?? null,
  };
}

function rowToSubmission(row: Record<string, unknown>): Submission {
  return {
    submissionId: String(row.submissionId),
    projectId: String(row.projectId),
    author: String(row.author),
    memberId: String(row.memberId),
    paths: parse<string[]>(row.paths as string, []),
    message: String(row.message),
    reviewers: parse<string[]>(row.reviewers as string, []),
    status: row.status as SubmissionStatus,
    createdAt: Number(row.createdAt),
    decidedAt: row.decidedAt === null ? null : Number(row.decidedAt),
    decidedBy: (row.decidedBy as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    baseSnapshotId: (row.baseSnapshotId as string | null) ?? null,
    snapshotId: (row.snapshotId as string | null) ?? null,
    staged: parse<Manifest | null>(row.staged as string, null),
  };
}

function rowToConflict(row: Record<string, unknown>): Conflict {
  return {
    conflictId: String(row.conflictId),
    projectId: String(row.projectId),
    submissionId: String(row.submissionId),
    paths: parse(row.paths as string, []),
    stewardId: (row.stewardId as string | null) ?? null,
    status: row.status as Conflict['status'],
    createdAt: Number(row.createdAt),
    resolvedAt: row.resolvedAt === null ? null : Number(row.resolvedAt),
    resolution: (row.resolution as Conflict['resolution']) ?? null,
    resolvedBy: (row.resolvedBy as string | null) ?? null,
  };
}

function rowToMember(row: Record<string, unknown>): Member {
  return {
    projectId: String(row.projectId),
    memberId: String(row.memberId),
    displayName: String(row.displayName),
    role: row.role as Member['role'],
    deviceName: String(row.deviceName),
    publicKey: String(row.publicKey),
    joinedAt: Number(row.joinedAt),
    leftAt: row.leftAt === null ? null : Number(row.leftAt),
    status: row.status as Member['status'],
  };
}

/** 打开（或创建）本地库；目录由调用方保证存在。 */
export function openStore(dbPath: string, options: StoreOptions = {}): SqliteStore {
  const log = options.log ?? createLogger('store');
  return new SqliteStore(dbPath, { ...options, log });
}
