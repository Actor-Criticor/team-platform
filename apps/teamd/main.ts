#!/usr/bin/env node
/**
 * teamd：本机常驻守护（默认 7788）。
 *
 * 组装顺序：配置 → 库 → CAS → 事件日志 → 总线 → 工作副本 → 提交服务 → 同步 → 算力（可选）→ HTTP。
 *
 * 本文件只做**组装与生命周期**；具体职责已拆到同目录：
 *  - `projector.ts`  事件 → 本地状态回放
 *  - `invite.ts`     邀请包编解码
 *  - `snapshot.ts`   主干 → 工作副本落地
 *  - `tool-registry.ts` MCP / HTTP 共用的工具表
 *  - `http.ts`       HTTP 路由与视图
 *  - `config.ts`     本机配置与身份
 */
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { openStore, type SqliteStore } from '../../packages/core/store.ts';
import { ContentStore } from '../../packages/core/cas.ts';
import { WorkstateTracker } from '../../packages/core/workstate.ts';
import { SubmitService } from '../../packages/core/submit.ts';
import { Ledger } from '../../packages/core/ledger.ts';
import { configureLog, createLogger } from '../../packages/core/log.ts';
import { EventLog } from '../../packages/sync/eventlog.ts';
import { SyncClient } from '../../packages/sync/client.ts';
import { CloudSyncClient } from '../../packages/sync/cloud.ts';
import { CloudRepo, parseCloudRepo } from '../../packages/sync/cloud-repo.ts';
import type { SyncEngine } from '../../packages/sync/engine.ts';
import { EV, isSoftEventType } from '../../packages/protocol/events.ts';
import { bootstrapUrls, lanUrls } from '../../packages/platform/net.ts';
import { exists, mkdirp, renameFile, writeFileAtomic } from '../../packages/platform/file.ts';
import {
  loadConfig,
  saveConfig,
  ensureDirs,
  dbPath,
  teamDir,
  logPath,
  newId,
  agentIdOf,
  applyCliOverrides,
  configPath,
  generateIdentityKeys,
  defaultDisplayName,
  samePort,
  setComputeEnabled as persistComputeEnabled,
} from './config.ts';
import { bindingPath, readBinding, writeBinding } from './binding.ts';
import {
  listRepoDir,
  listRepoFiles,
  readRepoLocation,
  repoFolderName,
  requiredRepoLocation,
  writeRepoLocation,
} from './repo.ts';
import { createHttpServer, type ComputeSurface, type HttpDeps } from './http.ts';
import { applyEventProjection, repairProjection } from './projector.ts';
import { buildInvite as buildInvitePackage, parseInvite } from './invite.ts';
import { hubPortOf, orderHubCandidates, pickHubCandidate } from './hub-select.ts';
import { ValidationError, requireKnownKeys, requireString } from './validate.ts';
import { materializeSnapshot as materializeSnapshotFromMain } from './snapshot.ts';
import { publicCloud } from './services.ts';
import { ToolRegistry } from './tool-registry.ts';

import type {
  EventBus,
  Logger,
  Module,
  ModuleContext,
  ToolDef,
} from '../../packages/protocol/contracts.ts';
import type {
  Actor,
  CloudSettings,
  PresenceState,
  Project,
  ProjectSettings,
  TeamConfig,
  TeamEvent,
} from '../../packages/protocol/types.ts';

export type { ToolDef };
export { ToolRegistry };

export type TeamdOptions = {
  dataDir?: string;
  workspaceDir?: string;
  port?: number;
  hubUrl?: string;
  computeEnabled?: boolean;
  displayName?: string;
  /** 测试用：关闭日志落盘 */
  quiet?: boolean;
  /** 测试用：团队仓库轮询间隔（默认 8s） */
  cloudPollMs?: number;
};

export type Teamd = {
  config: TeamConfig;
  store: SqliteStore;
  cas: ContentStore;
  eventLog: EventLog;
  bus: EventBus;
  ledger: Ledger;
  tools: ToolRegistry;
  httpServer: http.Server;
  ready: Promise<void>;
  start(): Promise<{ port: number; url: string }>;
  stop(): Promise<void>;
  createProject(input: {
    name: string;
    displayName?: string;
    deviceName?: string;
    /** 团队仓库（Gitee 仓库地址+令牌）；新队伍必填，缺省仅供旧项目/测试兼容。 */
    cloud?: unknown;
  }): Promise<{ project: Project; invite: string }>;
  joinProject(input: {
    invite: string;
    displayName?: string;
    deviceName?: string;
    preview?: boolean;
  }): Promise<Record<string, unknown>>;
  materializeSnapshot(): number;
  buildInvite(project: Project): string;
  /** 旧项目一次性绑定团队仓库（0.4.0 之前创建的项目没有 cloud；绑定后锁定） */
  setCloud(input: unknown): Promise<Record<string, unknown>>;
  state(): {
    projectId: string | null;
    tracker: WorkstateTracker | null;
    submit: SubmitService | null;
    sync: SyncEngine | null;
  };
};

const DEFAULT_SETTINGS: ProjectSettings = {
  approvalDirs: [],
  stewards: [],
  snapshotIntervalMs: 10 * 60 * 1000,
  previewEnabled: false,
};

export function createTeamd(options: TeamdOptions = {}): Teamd {
  const baseConfig = loadConfig({ dataDir: options.dataDir });
  let config: TeamConfig = {
    ...baseConfig,
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.hubUrl ? { hubUrl: options.hubUrl } : {}),
    ...(options.computeEnabled === undefined ? {} : { computeEnabled: options.computeEnabled }),
    ...(options.displayName ? { displayName: options.displayName } : {}),
  };
  ensureDirs(config);
  if (!options.quiet) configureLog({ file: logPath(config), level: 'info' });
  const log = createLogger('teamd');

  const store = openStore(dbPath(config), { log: log.child('store') });
  const cas = new ContentStore(teamDir(config), { log: log.child('cas') });
  const eventLog = new EventLog({ store, nodeId: config.nodeId, log: log.child('events') });
  const tools = new ToolRegistry();

  ensureIdentity();

  /* --------------------------- 项目运行时 --------------------------- */

  /* 项目绑定：`<工作区>/.team/project.json` 优先，其次回退到旧版全局 config.projectId。
     旧配置首次启动时顺手补写绑定，老用户不用手动迁移。 */
  const initialBinding = readBinding(config.workspaceDir);
  let currentProjectId: string | null = null;
  if (initialBinding !== null && store.getProject(initialBinding.projectId) !== null) {
    currentProjectId = initialBinding.projectId;
  } else if (config.projectId !== '' && store.getProject(config.projectId) !== null) {
    currentProjectId = config.projectId;
  }
  if (currentProjectId !== null && initialBinding === null) {
    const bound = store.getProject(currentProjectId);
    if (bound !== null) {
      try {
        writeBinding(config.workspaceDir, { projectId: bound.projectId, name: bound.name });
        log.info('已把项目绑定写入工作区', { path: bindingPath(config.workspaceDir) });
      } catch (error) {
        log.warn('项目绑定写入失败（不影响启动）', { error: (error as Error).message });
      }
    }
  }
  let tracker: WorkstateTracker | null = null;
  let submit: SubmitService | null = null;
  let sync: SyncEngine | null = null;
  let computeModule: Module | null = null;
  let computeSurface: ComputeSurface | null = null;

  const listeners = new Set<(event: TeamEvent) => void>();
  let busRef: EventBus | null = null;

  /** 总线代理：Ledger 先建、总线后建，用代理断开构造顺序依赖。 */
  const busProxy: EventBus = {
    emit: (type, payload, refs, actor) => {
      if (busRef === null) throw new Error('事件总线尚未就绪');
      return busRef.emit(type, payload, refs, actor);
    },
    on: (listener) => (busRef === null ? () => {} : busRef.on(listener)),
    listeners: () => (busRef === null ? 0 : busRef.listeners()),
  };

  const ledger = new Ledger({ store, bus: busProxy, log: log.child('ledger') });

  class LocalBus implements EventBus {
    emit(
      type: string,
      payload: unknown,
      refs: string[] = [],
      actor: Actor | null = null,
    ): TeamEvent {
      if (currentProjectId === null) throw new Error('尚未加入项目，不能产生事件');
      if (isSoftEventType(type)) {
        const softEvent = eventLog.createLocal({
          projectId: currentProjectId,
          type,
          payload,
          refs,
          actor: actor ?? systemActor(),
        });
        notify(softEvent);
        return softEvent;
      }
      const event = eventLog.createLocal({
        projectId: currentProjectId,
        type,
        payload,
        refs,
        actor: actor ?? humanActor(),
      });
      eventLog.append(event);
      notify(event);
      applyEvent(event);
      scheduleFlush();
      return event;
    }

    on(listener: (event: TeamEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    listeners(): number {
      return listeners.size;
    }
  }

  busRef = new LocalBus();
  const bus = busProxy;

  function notify(event: TeamEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        log.warn('事件监听器失败', { error: (error as Error).message });
      }
    }
  }

  let flushTimer: NodeJS.Timeout | null = null;
  function scheduleFlush(): void {
    if (sync === null || flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void sync?.pushOutbox().catch((error: unknown) => {
        log.debug('推送失败（等待重连）', { error: (error as Error).message });
      });
    }, 60);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function ensureIdentity(): void {
    const existing = store.getIdentity();
    if (existing !== null) {
      config = {
        ...config,
        nodeId: existing.nodeId,
        memberId: existing.memberId || config.memberId,
      };
      saveConfig(config);
      return;
    }
    const keys = generateIdentityKeys();
    store.setIdentity({
      nodeId: config.nodeId,
      memberId: config.memberId,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      createdAt: Date.now(),
    });
    saveConfig(config);
  }

  function humanActor(): Actor {
    return { kind: 'human', memberId: config.memberId || null, agentId: null };
  }

  function systemActor(): Actor {
    return { kind: 'system', memberId: null, agentId: null };
  }

  /** 事件回放到本地状态（实现见 projector.ts）。 */
  function applyEvent(event: TeamEvent): void {
    applyEventProjection({ store, projectId: currentProjectId, log }, event);
  }

  /** 仓库（工作副本）根目录：可能在工作区根，也可能是工作区内的子目录。 */
  let repoLocation = readRepoLocation(config.workspaceDir);
  const repoRoot = (): string => repoLocation.root;

  /**
   * 应用平台托管的仓库布局：
   *  - 期望位置 = 工作区 / 「仓库<8位编码>」
   *  - 旧布局（仓库=工作区根/其它目录）→ 把**主干里跟踪的文件**移到新目录，无关文件留在原地不共享
   *  - 写回 .team/repo.json
   */
  async function ensureStandardRepoLayout(projectId: string): Promise<void> {
    const expected = requiredRepoLocation(config.workspaceDir, projectId);
    if (repoLocation.subdir === expected.subdir && repoLocation.root === expected.root) return;
    const previousRoot = repoLocation.root;
    mkdirp(expected.root);
    try {
      writeRepoLocation(config.workspaceDir, expected.subdir);
    } catch (error) {
      log.warn('仓库位置写入失败', { error: (error as Error).message });
      return;
    }
    // 迁移主干里跟踪的文件：从旧仓库根移到新仓库根（相对路径保持不变）
    const latest = store.latestSnapshot(projectId);
    let moved = 0;
    if (latest !== null) {
      for (const relPath of Object.keys(latest.files)) {
        const from = path.join(previousRoot, relPath);
        const to = path.join(expected.root, relPath);
        if (from === to || !exists(from)) continue;
        try {
          mkdirp(path.dirname(to));
          renameFile(from, to);
          moved += 1;
        } catch (error) {
          log.warn('仓库文件迁移失败', { path: relPath, error: (error as Error).message });
        }
      }
    }
    repoLocation = readRepoLocation(config.workspaceDir);
    log.info('仓库布局已就绪', {
      dir: repoLocation.subdir,
      movedFiles: moved,
      previous: previousRoot,
    });
  }

  /** 邀请包解码（实现见 invite.ts）。 */
  function buildInvite(project: Project): string {
    return buildInvitePackage(project, hubPortOf(config.hubUrl));
  }

  /** 主干落地（实现见 snapshot.ts）：只更新本地未改过的文件，本地修改永不覆盖。 */
  function materializeSnapshot(options: { restoreDeleted?: boolean } = {}): number {
    return materializeSnapshotFromMain({
      store,
      cas,
      workspaceDir: repoRoot(),
      projectId: currentProjectId,
      log,
      base: tracker?.baseManifest() ?? null,
      restoreDeleted: options.restoreDeleted ?? true,
      onWritten: () => tracker?.refresh(),
    });
  }

  /**
   * 本地基线自愈：新节点 join 时历史事件可能还在路上，导致 base 没设上。
   * 任何时候发现「基线为空但主干已有快照」，就把基线对齐到主干
   * （只在新加入/恢复场景发生；工作副本此时本来就应等于主干）。
   */
  function healBase(reason: string): void {
    if (tracker === null || currentProjectId === null) return;
    if (tracker.baseSnapshotId !== null) return;
    const latest = store.latestSnapshot(currentProjectId);
    if (latest === null) return;
    tracker.setBase(latest);
    tracker.refresh();
    log.info('已补齐本地基线', { reason, snapshotId: latest.snapshotId.slice(0, 8) });
  }

  /** 仓库位置 + 本地状态（工作台「仓库位置」入口用）。 */
  function repoStatus(): Record<string, unknown> {
    return {
      workspaceDir: config.workspaceDir,
      subdir: repoLocation.subdir,
      name: repoLocation.subdir === '' ? '' : path.basename(repoLocation.root),
      locked: true,
      root: repoLocation.root,
      projectId: currentProjectId,
      changes: submit === null ? 0 : submit.changeCount(),
      lastScanAt: tracker?.lastScanTime ?? null,
      baselineSnapshotId:
        currentProjectId === null ? null : (store.latestSnapshot(currentProjectId)?.snapshotId ?? null),
    };
  }

  /** 换仓库位置：写 sidecar → 重建运行时（扫描/落地/提交都跟着新根走）。 */
  /** 仓库位置由平台托管，不允许手动更换（保留函数只为接口兼容）。 */
  async function setRepoLocation(_subdir: string): Promise<Record<string, unknown>> {
    throw new Error('仓库位置由平台自动管理，不允许更改');
  }

  /** 列仓库某个目录（文件选择器用）。 */
  function repoDirListing(relDir: string) {
    return listRepoDir(repoLocation.root, relDir);
  }

  /** 递归列某个目录下的文件（提交整个文件夹用）。 */
  function repoFiles(relDir: string) {
    return listRepoFiles(repoLocation.root, relDir);
  }

  /** 设备级算力开关：开启则装载模块，关闭则卸载（执行器会先停任务）。 */
  async function setComputeFlag(enabled: boolean): Promise<{ enabled: boolean }> {
    config = persistComputeEnabled(config, enabled, configPath(config.dataDir));
    if (enabled) {
      if (computeModule === null) computeModule = await loadComputeModule();
    } else if (computeModule !== null) {
      await computeModule.onStop();
      computeModule = null;
      computeSurface = null;
      // 关闭算力后在场状态失去意义：回到「正常」
      sync?.setPresence('present');
      log.info('算力模块已关闭（设备级）');
    }
    return { enabled: config.computeEnabled };
  }

  /**
   * 变动日志：提交记录 + 打回记录（按时间倒序）。
   * 每条都带相对路径，界面才能说清"谁对哪些文件做了什么"。
   */
  /**
   * 把冲突两边的文件落到工作区，方便负责人在本地用各自工具对比：
   *   <仓库>/.team/conflict-<id 后 8 位>/earlier/<路径>  （先提交版）
   *   <仓库>/.team/conflict-<id 后 8 位>/later/<路径>    （后提交版）
   * .team 不参与扫描/提交，不会污染主干。
   */
  function materializeConflict(conflictId: string): { dir: string; earlier: number; later: number } {
    const conflict = store.getConflict(conflictId);
    if (conflict === null) throw new Error('冲突不存在');
    const shortId = conflictId.slice(-8);
    const dir = path.join(repoRoot(), '.team', `conflict-${shortId}`);
    const writeSide = (side: 'earlier' | 'later'): number => {
      let count = 0;
      for (const item of conflict.paths) {
        const entry = side === 'earlier' ? item.head : item.mine;
        if (entry === null || entry === undefined || !cas.has(entry.hash)) continue;
        const target = path.join(dir, side, item.path);
        try {
          mkdirp(path.dirname(target));
          writeFileAtomic(target, cas.get(entry.hash));
          count += 1;
        } catch (error) {
          log.warn('冲突文件落盘失败', { path: item.path, error: (error as Error).message });
        }
      }
      return count;
    };
    const earlier = writeSide('earlier');
    const later = writeSide('later');
    return { dir, earlier, later };
  }

  function changeLog(limit: number): Array<Record<string, unknown>> {
    if (currentProjectId === null) return [];
    const count = Math.max(1, Math.min(500, Math.floor(limit)));
    const members = store.listMembers(currentProjectId);
    const nameOf = (memberId: string | null): string => {
      if (memberId === null || memberId === '') return '某人';
      const found = members.find((member) => member.memberId === memberId);
      return found?.displayName ?? memberId;
    };
    const entries: Array<Record<string, unknown>> = [];

    // 从主干头沿 parent 链往回走：比按插入顺序/时间排序可靠（历史快照可能先于新快照插入）
    let snapshot = store.latestSnapshot(currentProjectId);
    let walked = 0;
    while (snapshot !== null && walked < count) {
      walked += 1;
      // 快照里的 files 是**累计清单**，日志只关心这一次提交相对父快照变了哪些文件
      const parent = snapshot.parent === null ? null : store.getSnapshot(currentProjectId, snapshot.parent);
      const parentFiles = parent?.files ?? {};
      const paths: string[] = [];
      for (const [relPath, entry] of Object.entries(snapshot.files)) {
        const previous = parentFiles[relPath];
        if (previous === undefined || previous.hash !== entry.hash) paths.push(relPath);
      }
      for (const relPath of Object.keys(parentFiles)) {
        if (snapshot.files[relPath] === undefined) paths.push(relPath);
      }
      entries.push({
        kind: 'commit',
        at: snapshot.createdAt,
        by: snapshot.author,
        author: snapshot.author,
        paths,
        total: paths.length,
      });
      snapshot = snapshot.parent === null ? null : store.getSnapshot(currentProjectId, snapshot.parent);
    }

    for (const event of store.latestEvents(currentProjectId, 400)) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === EV.SUBMIT_REJECTED) {
        const paths = Array.isArray(payload.paths) ? (payload.paths as string[]) : [];
        entries.push({
          kind: 'reject',
          at: event.createdAt,
          by: nameOf(typeof payload.by === 'string' ? payload.by : (event.actor?.memberId ?? null)),
          author: (typeof payload.author === 'string' ? payload.author : null) ?? nameOf(null),
          paths,
          total: paths.length,
          reason: typeof payload.reason === 'string' ? payload.reason : '',
        });
        continue;
      }
      if (event.type !== EV.CONFLICT_RESOLVED) continue;
      const action = String(payload.action ?? '');
      if (action !== 'reject' && action !== 'rejectA' && action !== 'rejectB') continue;
      const submissionId = String(payload.submissionId ?? '');
      const submission = submissionId === '' ? null : store.getSubmission(submissionId);
      const paths = submission?.paths ?? [];
      entries.push({
        kind: 'reject',
        at: event.createdAt,
        by: nameOf(event.actor?.memberId ?? null),
        author: submission?.author ?? '某人',
        paths,
        total: paths.length,
        reason: action === 'rejectB' ? '采用后到版本' : '冲突裁决',
      });
    }

    entries.sort((a, b) => Number(b.at) - Number(a.at));
    return entries.slice(0, count);
  }

  /** 在仓库里新建目录（文件选择器用；仓库根不允许越界）。 */
  function repoMkdir(relPath: string): { path: string; root: string } {
    const normalized = String(relPath ?? '').replaceAll('\\\\', '/').replace(/^\.?\//, '');
    const target = normalized === '' ? repoRoot() : path.join(repoRoot(), normalized);
    const rel = path.relative(repoRoot(), target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('目录必须在仓库内');
    mkdirp(target);
    return { path: normalized, root: target };
  }
  /** 构建/重建项目相关服务（创建、加入、启动各一次）。 */
  async function buildRuntime(): Promise<void> {
    await stopRuntime();
    if (currentProjectId === null) return;
    const projectId = currentProjectId;
    const project = store.getProject(projectId);
    if (project === null) return;
    // 兼容 0.4.1 及更早版本可能留下的"终态丢失"（先收到 accepted 后收到 requested）
    try {
      repairProjection({ store, projectId, log: log.child('projector') });
    } catch (error) {
      log.warn('历史终态修复失败（不影响启动）', { error: (error as Error).message });
    }

    tracker = new WorkstateTracker({
      rootDir: repoRoot(),
      projectId,
      store,
      cas,
      log: log.child('workstate'),
      persistence: {
        load: () => {
          const value = store.getMeta(`base:${projectId}`);
          return value === null || value === '' ? null : value;
        },
        save: (snapshotId) => store.setMeta(`base:${projectId}`, snapshotId ?? ''),
      },
    });
    submit = new SubmitService({
      store,
      cas,
      bus,
      tracker,
      projectId,
      memberId: config.memberId,
      displayName: config.displayName,
      log: log.child('submit'),
      materialize: () => {
        materializeSnapshot({ restoreDeleted: false });
      },
    });
    tracker.refresh();
    tracker.startWatching();

    // ---- 同步通道：团队仓库（Gitee）优先；旧项目没绑定时才走本地 Hub 兼容路径 ----
    const cloud = project.cloud;
    if (cloud !== undefined && cloud.token !== '') {
      log.info('使用团队仓库', { provider: cloud.provider, repo: `${cloud.owner}/${cloud.repo}` });
      sync = new CloudSyncClient({
        cloud,
        projectId,
        nodeId: config.nodeId,
        memberId: config.memberId,
        store,
        eventLog,
        cas,
        log: log.child('sync'),
        ...(options.cloudPollMs === undefined ? {} : { pollMs: options.cloudPollMs }),
        onSnapshotReady: () => {
          try {
            tracker?.refresh();
            if (tracker === null || currentProjectId === null) return;
            const latest = store.latestSnapshot(currentProjectId);
            if (latest === null || tracker.changes().length > 0) return;
            // 只有工作副本完整包含最新快照时才能推进基线；否则新文件还没落地，
            // 推进后会被误判成"本地删除"。
            for (const relPath of Object.keys(latest.files)) {
              try {
                if (!exists(path.join(repoRoot(), relPath))) return;
              } catch {
                return;
              }
            }
            tracker.setBase(latest);
          } catch (error) {
            log.warn('快照就绪后重扫失败', { error: (error as Error).message });
          }
        },
      });
    } else {
      // ---- 选 Hub：多机协作必须连同一个 Hub ----
      // 创建方：把本机 Hub 的 bootstrap 地址（含局域网 IP）写回项目，邀请包会带上
      const hubPort = hubPortOf(config.hubUrl);
      if (project.leaderId === config.memberId) {
        const canonical = [config.hubUrl, ...lanUrls(hubPort)];
        const merged = [...new Set([...canonical, ...project.hubUrls])];
        if (JSON.stringify(merged) !== JSON.stringify(project.hubUrls)) {
          project.hubUrls = merged;
          store.putProject(project);
        }
      }
      const preferRemote = project.leaderId !== config.memberId;
      const candidates = orderHubCandidates(
        [config.hubUrl, ...project.hubUrls.filter((item) => !samePort(item, config.port))],
        preferRemote,
      );
      const picked = await pickHubCandidate(candidates);
      const hubUrl = picked.url || config.hubUrl;
      const hasRemote = candidates.some((item) => !/[:]\/\/(127\.0\.0\.1|localhost)[:/]/.test(item));
      if (picked.reachable !== true && hasRemote) {
        log.warn('所有局域网 Hub 地址都不可达，暂时连本机 Hub（两台机器会看不到彼此，请检查防火墙/邀请包）', {
          candidates,
        });
      } else {
        log.info('已连接 Hub', { hubUrl, reachable: picked.reachable });
      }
      sync = new SyncClient({
        hubUrl,
        projectId,
        nodeId: config.nodeId,
        memberId: config.memberId,
        store,
        eventLog,
        cas,
        log: log.child('sync'),
      });
    }
    sync.onEvent((event) => {
      notify(event);
      applyEvent(event);
      healBase('收到事件');
      // 远端来了新快照：重扫工作副本，清掉"我的提交已合入"这类过期变更项。
      // 这里不自动 materialize：本地若有意删除/修改了基线文件，自动同步会干扰本地意图；
      // 新文件与远端修改由用户点「更新仓库」补齐（只更新本地未改过的文件，本地修改永不覆盖）。
      if (event.type === EV.SNAPSHOT_CREATED) {
        try {
          tracker?.refresh();
        } catch (error) {
          log.warn('收到快照后重扫失败', { error: (error as Error).message });
        }
      }
    });
    if (config.computeEnabled && computeModule === null) {
      computeModule = await loadComputeModule();
    }
    void sync.start();
  }

  async function stopRuntime(): Promise<void> {
    tracker?.stopWatching();
    if (sync !== null) await sync.stop();
    tracker = null;
    submit = null;
    sync = null;
  }

  /** 算力模块按需加载：目录被删掉也不影响核心。 */
  async function loadComputeModule(): Promise<Module | null> {
    try {
      const mod = (await import('../../packages/compute/module.ts')) as {
        createComputeModule(options: {
          nodeId: string;
          memberId: string;
          log: Logger;
          limits: { maxCpuPercent: number; maxMemoryPercent: number; defaultLeaseMinutes: number };
        }): Module;
      };
      const instance = mod.createComputeModule({
        nodeId: config.nodeId,
        memberId: config.memberId,
        log: log.child('compute'),
        limits: { maxCpuPercent: 80, maxMemoryPercent: 70, defaultLeaseMinutes: 30 },
      });
      const ctx: ModuleContext = { store, cas, bus, tools, config, log: log.child('compute') };
      await instance.onStart(ctx);
      computeSurface = {
        enabled: true,
        setState(state: PresenceState) {
          (instance as unknown as { setState(value: PresenceState): void }).setState(state);
        },
        status() {
          return (instance as unknown as { status(): unknown }).status();
        },
        jobs() {
          const executor = (instance as unknown as { executor?: { status(): { jobs: Array<Record<string, unknown>> } } })
            .executor;
          return executor === undefined ? [] : executor.status().jobs;
        },
        kill(jobId: string) {
          const executor = (instance as unknown as { executor?: { kill(id: string): boolean } }).executor;
          return executor === undefined ? false : executor.kill(jobId);
        },
      };
      log.info('算力模块已启用（设备级）');
      return instance;
    } catch (error) {
      log.warn('算力模块不可用，按关闭处理', { error: (error as Error).message });
      computeSurface = null;
      return null;
    }
  }

  /**
   * 解析"团队仓库"入参（Gitee 仓库地址 + 令牌 + 可选分支/API 地址）。
   * 只做形状校验，不探测、不落库。
   */
  function parseCloudBinding(raw: unknown, where: string): CloudSettings {
    const body = requireKnownKeys(raw, ['provider', 'repo', 'token', 'branch', 'apiBase'], where);
    if (body.provider !== undefined && body.provider !== 'gitee') {
      throw new ValidationError('BAD_INPUT', '只支持 Gitee 团队仓库（provider 必须是 gitee）');
    }
    const repoText = requireString(body.repo, 'Gitee 仓库地址', { max: 300 });
    const parsed = parseCloudRepo(repoText);
    if (parsed === null) {
      throw new ValidationError(
        'BAD_INPUT',
        '仓库地址格式不对：应形如 https://gitee.com/用户名/仓库名（只支持 Gitee 私有仓库）',
      );
    }
    const token = requireString(body.token, '私人令牌', { max: 300 });
    const branchInput = requireString(body.branch, '分支', { max: 120, optional: true, allowEmpty: true });
    const apiBaseInput = requireString(body.apiBase, 'API 地址', { max: 300, optional: true, allowEmpty: true });
    return {
      provider: 'gitee',
      owner: parsed.owner,
      repo: parsed.repo,
      token,
      ...(branchInput !== '' ? { branch: branchInput } : {}),
      ...(apiBaseInput !== '' ? { apiBase: apiBaseInput } : {}),
    };
  }

  /**
   * 校验并探测团队仓库，返回固定下来的配置（补上解析出的分支）。
   *  - 新队伍：仓库里不能出现过 events/、objects/、presence/（别人用过的不行）；
   *  - 旧项目一次性绑定：允许仓库里已有历史，只校验它可读。
   */
  async function checkCloudBinding(input: CloudSettings, options: { requireClean: boolean }): Promise<CloudSettings> {
    const repo = new CloudRepo(input, { log: log.child('cloud') });
    let info: { branch: string };
    try {
      info = await repo.probe();
    } catch (error) {
      throw new ValidationError('CLOUD_UNREACHABLE', `连接团队仓库失败：${(error as Error).message}`);
    }
    if (options.requireClean) {
      const occupied: string[] = [];
      try {
        for (const pathName of ['events', 'objects', 'presence']) {
          if (await repo.pathExists(pathName)) occupied.push(`${pathName}/`);
        }
      } catch (error) {
        throw new ValidationError('CLOUD_UNREACHABLE', `检查团队仓库是否被占用时失败：${(error as Error).message}`);
      }
      if (occupied.length > 0) {
        throw new ValidationError(
          'CLOUD_REPO_IN_USE',
          `这个 Gitee 仓库已经被别的队伍或旧版本使用过（存在 ${occupied.join('、')}），请新建一个干净的私有仓库再发起队伍`,
        );
      }
    }
    return { ...input, branch: info.branch };
  }

  async function createProject(input: {
    name: string;
    displayName?: string;
    deviceName?: string;
    cloud?: unknown;
  }): Promise<{ project: Project; invite: string }> {
    // 防护：本机已有项目时禁止再建（避免误操作/异常启动把旧项目顶掉）
    const existingProjects = store.listProjects();
    if (existingProjects.length > 0) {
      throw new Error(
        `本机已有项目「${existingProjects[0]!.name}」，不能再新建。要换项目请先清空 ${config.workspaceDir} 的 .team 目录。`,
      );
    }
    const bindingNow = readBinding(config.workspaceDir);
    if (bindingNow !== null) {
      throw new Error(
        `工作区绑定了项目 ${bindingNow.projectId}，但本机数据库里没有它。请重新加入该项目（用邀请包 /api/join），不要新建。`,
      );
    }
    const displayName = input.displayName?.trim() || config.displayName || defaultDisplayName();
    // 团队仓库先校验、再落库：校验失败不留下任何项目/绑定。
    const cloudInput =
      input.cloud === undefined || input.cloud === null ? null : parseCloudBinding(input.cloud, '团队仓库参数');
    const cloud = cloudInput === null ? null : await checkCloudBinding(cloudInput, { requireClean: true });
    const projectId = newId('p');
    const project: Project = {
      projectId,
      name: input.name,
      createdAt: Date.now(),
      leaderId: config.memberId,
      inviteSecret: randomBytes(16).toString('hex'),
      hubUrls: bootstrapUrls(hubPortOf(config.hubUrl), [config.hubUrl]),
      settings: { ...DEFAULT_SETTINGS },
      ...(cloud === null ? {} : { cloud }),
    };
    store.putProject(project);
    config = { ...config, projectId, displayName };
    saveConfig(config);
    currentProjectId = projectId;
    // 绑定到工作区：从此这个目录就是项目目录，DSH 侧据此判断会话归属
    try {
      writeBinding(config.workspaceDir, { projectId, name: project.name });
    } catch (error) {
      log.warn('项目已创建，但绑定写入失败', { error: (error as Error).message });
    }
    await ensureStandardRepoLayout(projectId);
    store.putMember({
      projectId,
      memberId: config.memberId,
      displayName,
      role: 'leader',
      deviceName: input.deviceName?.trim() || hostName(),
      publicKey: store.getIdentity()?.publicKey ?? '',
      joinedAt: Date.now(),
      leftAt: null,
      status: 'active',
    });
    await buildRuntime();
    bus.emit(
      EV.MEMBER_JOINED,
      {
        memberId: config.memberId,
        displayName,
        role: 'leader',
        deviceName: input.deviceName ?? hostName(),
      },
      [`member:${config.memberId}`],
    );
    log.info('项目已创建', { projectId, name: project.name });
    return { project, invite: buildInvite(project) };
  }

  async function joinProject(input: {
    invite: string;
    displayName?: string;
    deviceName?: string;
    preview?: boolean;
  }): Promise<Record<string, unknown>> {
    const invite = parseInvite(input.invite);
    if (input.preview === true) {
      return {
        preview: true,
        projectName: invite.projectName,
        projectId: invite.projectId,
        hubUrls: invite.hubUrls,
        cloud:
          invite.cloud === undefined
            ? null
            : {
                provider: invite.cloud.provider,
                owner: invite.cloud.owner,
                repo: invite.cloud.repo,
                ...(invite.cloud.branch ? { branch: invite.cloud.branch } : {}),
              },
      };
    }
    const existing = store.getProject(invite.projectId);
    if (existing !== null && existing.inviteSecret !== invite.secret) {
      throw new Error('邀请包密钥与本地记录不一致');
    }
    /**
     * 重新加入/导入新邀请包：
     *  - 团队仓库只在"本地尚未绑定"时从邀请包补上（旧项目迁移）；
     *  - 已绑定就锁定，邀请包里的不同仓库配置被忽略，不会被换掉；
     *  - Hub 地址只用于旧项目未绑定前的兼容路径。
     */
    if (existing !== null) {
      let changed = false;
      if (Array.isArray(invite.hubUrls) && invite.hubUrls.length > 0) {
        existing.hubUrls = invite.hubUrls;
        changed = true;
      }
      if (existing.cloud === undefined && invite.cloud !== undefined) {
        existing.cloud = invite.cloud;
        changed = true;
        log.info('已从邀请包导入团队仓库配置', { repo: `${invite.cloud.owner}/${invite.cloud.repo}` });
      } else if (
        existing.cloud !== undefined &&
        invite.cloud !== undefined &&
        (existing.cloud.owner !== invite.cloud.owner || existing.cloud.repo !== invite.cloud.repo)
      ) {
        log.warn('本地已绑定团队仓库，忽略邀请包里的不同仓库', {
          local: `${existing.cloud.owner}/${existing.cloud.repo}`,
          invite: `${invite.cloud.owner}/${invite.cloud.repo}`,
        });
      }
      if (changed) store.putProject(existing);
    }
    const displayName = input.displayName?.trim() || config.displayName || defaultDisplayName();
    config = { ...config, projectId: invite.projectId, displayName };
    store.putProject(
      existing ?? {
        projectId: invite.projectId,
        name: invite.projectName,
        createdAt: Date.now(),
        leaderId: '',
        inviteSecret: invite.secret,
        hubUrls: invite.hubUrls,
        settings: { ...DEFAULT_SETTINGS },
        ...(invite.cloud === undefined ? {} : { cloud: invite.cloud }),
      },
    );
    currentProjectId = invite.projectId;
    saveConfig(config);
    await ensureStandardRepoLayout(invite.projectId);
    try {
      writeBinding(config.workspaceDir, {
        projectId: invite.projectId,
        name: existing?.name ?? invite.projectName,
      });
    } catch (error) {
      log.warn('已加入项目，但绑定写入失败', { error: (error as Error).message });
    }
    // 已有成员导入新邀请包（旧项目迁移）时不重复发 member.joined，也不改角色。
    const memberRow = store.getMember(invite.projectId, config.memberId);
    const alreadyMember = memberRow !== null && memberRow.status === 'active';
    const role = memberRow?.role ?? 'member';
    store.putMember({
      projectId: invite.projectId,
      memberId: config.memberId,
      displayName,
      role,
      deviceName: input.deviceName?.trim() || hostName(),
      publicKey: store.getIdentity()?.publicKey ?? '',
      joinedAt: memberRow?.joinedAt ?? Date.now(),
      leftAt: null,
      status: 'active',
    });
    await buildRuntime();
    if (!alreadyMember) {
      bus.emit(
        EV.MEMBER_JOINED,
        {
          memberId: config.memberId,
          displayName,
          role,
          deviceName: input.deviceName ?? hostName(),
        },
        [`member:${config.memberId}`],
      );
    }
    if (sync !== null) {
      // 加入快路径：pullOnce 只等最新快照可用，历史内容后台补。
      await sync.pullOnce();
      const latest = store.latestSnapshot(invite.projectId);
      if (latest !== null) tracker?.setBase(latest);
    }
    materializeSnapshot();
    /**
     * 兜底：工作副本刚落地就应该和主干一致，本地基线必须指向主干最新快照。
     * 否则第一次提交的 base=null，冲突检测会失效（甚至覆盖别人的改动）。
     */
    if (tracker !== null) {
      const headAfterJoin = store.latestSnapshot(invite.projectId);
      if (headAfterJoin !== null && tracker.baseSnapshotId === null) {
        tracker.setBase(headAfterJoin);
        tracker.refresh();
        log.info('已把本地基线对齐到主干', { snapshotId: headAfterJoin.snapshotId.slice(0, 8) });
      }
    }
    log.info('已加入项目', { projectId: invite.projectId, memberId: config.memberId });
    return {
      projectName: invite.projectName,
      projectId: invite.projectId,
      memberId: config.memberId,
      joined: true,
    };
  }

  /**
   * 旧项目一次性绑定团队仓库（0.4.0 之前建的项目没有 cloud）。
   *  - 已绑定：一律 409，不能再改；
   *  - 未绑定：探测仓库后写入并锁定，自动补种本机历史事件；
   *  - 不再区分发起人：任何成员都可以完成这一次绑定，建议由队长操作后重新发邀请包。
   */
  async function setCloud(input: unknown): Promise<Record<string, unknown>> {
    if (currentProjectId === null) throw new ValidationError('NO_PROJECT', '本机尚未加入项目');
    const project = store.getProject(currentProjectId);
    if (project === null) throw new ValidationError('NO_PROJECT', '项目不存在');
    if (project.cloud !== undefined) {
      throw new ValidationError(
        'CLOUD_LOCKED',
        '团队仓库在建队/绑定时已经固定，不能更换；要换仓库请重新发起队伍',
        409,
      );
    }
    const cloudInput = parseCloudBinding(input, '团队仓库参数');
    // 旧项目允许仓库里已有历史（例如中途换过测试仓库）；新队伍才要求干净仓库。
    const bound = await checkCloudBinding(cloudInput, { requireClean: false });
    project.cloud = bound;
    store.putProject(project);
    await buildRuntime();
    log.info('旧项目已绑定团队仓库', { repo: `${bound.owner}/${bound.repo}`, branch: bound.branch });
    return { ok: true, bound: true, cloud: publicCloud(bound) };
  }

  /**
   * 消息中心的数据依赖。全部用 getter 或闭包，保证读到的是**当前**的
   * projectId / submit / sync，而不是构造这一刻的快照。
   */
  const centerDeps: CenterDeps = {
    get config() {
      return config;
    },
    store,
    now: () => Date.now(),
    listChanges: (limit: number) => (submit === null ? [] : submit.listChanges(limit)),
    changeCount: () => (submit === null ? 0 : submit.changeCount()),
    recentEvents: (limit: number) =>
      currentProjectId === null ? [] : store.latestEvents(currentProjectId, limit),
    emit: (type: string, payload: unknown, refs?: string[]) => {
      bus.emit(type, payload, refs);
    },
    get computeEnabled() {
      return config.computeEnabled;
    },
    syncStatus: () =>
      sync === null ? { connection: 'disconnected', cursor: 0, outbox: 0 } : sync.status(),
    pathPrefix: () => {
      const base = path.basename(config.workspaceDir);
      const sub = repoLocation.subdir.replaceAll('/', '\\');
      return sub === '' ? `${base}\\` : `${base}\\${sub}\\`;
    },
  };

  const httpServer = createHttpServer({
    get config() {
      return config;
    },
    store,
    cas,
    bus,
    ledger,
    log: log.child('http'),
    get compute() {
      return computeSurface;
    },
    state() {
      return { projectId: currentProjectId, tracker, submit, sync };
    },
    agentId() {
      return agentIdOf(config.nodeId, config.memberId);
    },
    buildInvite,
    createProject,
    joinProject,
    setCloud: (input: unknown) => setCloud(input),
    materializeSnapshot,
    remind(submission) {
      if (currentProjectId === null) return;
      bus.emit(
        EV.MESSAGE_POSTED,
        {
          channel: 'human',
          kind: 'remind',
          text: `提醒：请尽快处理 ${submission.author} 的提交（${submission.message}）`,
          refs: [`sub:${submission.submissionId}`],
          mention: submission.reviewers,
        },
        [`sub:${submission.submissionId}`],
      );
    },
    center: centerDeps,
    healBase: () => healBase('状态查询'),
    materializeConflict: (conflictId: string) => materializeConflict(conflictId),
    repo: () => repoStatus(),
    setRepo: (subdir: string) => setRepoLocation(subdir),
    repoDir: (relDir: string) => repoDirListing(relDir),
    repoFiles: (relDir: string) => repoFiles(relDir),
    setComputeEnabled: (enabled: boolean) => setComputeFlag(enabled),
    changeLog: (limit: number) => changeLog(limit),
    repoMkdir: (relPath: string) => repoMkdir(relPath),
  } as HttpDeps);

  const ready = (async () => {
    if (currentProjectId === null) return;
    await ensureStandardRepoLayout(currentProjectId);
    await buildRuntime();
  })();

  const teamd: Teamd = {
    get config() {
      return config;
    },
    store,
    cas,
    eventLog,
    bus,
    ledger,
    tools,
    httpServer,
    ready,
    async start() {
      await ready;
      if (httpServer.listening) {
        const address = httpServer.address() as AddressInfo;
        return { port: address.port, url: `http://127.0.0.1:${address.port}` };
      }
      await new Promise<void>((resolve) => {
        httpServer.listen(config.port, '0.0.0.0', resolve);
      });
      const address = httpServer.address() as AddressInfo;
      const url = `http://127.0.0.1:${address.port}`;
      log.info('teamd 已启动', { port: address.port, workspace: config.workspaceDir });
      return { port: address.port, url };
    },
    async stop() {
      await stopRuntime();
      if (computeModule !== null) {
        await computeModule.onStop();
        computeModule = null;
        computeSurface = null;
      }
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      store.close();
    },
    createProject,
    joinProject,
    setCloud,
    materializeSnapshot,
    buildInvite,
    state() {
      return { projectId: currentProjectId, tracker, submit, sync };
    },
  };

  return teamd;
}

function hostName(): string {
  return String(process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? '本机');
}

/* ------------------------------- CLI ------------------------------- */

function isEntryPoint(): boolean {
  const entry = process.argv[1] ?? '';
  const normalized = entry.replaceAll('\\', '/');
  // 仓库里直接跑 .ts；打包后的 runtime 是预编译 .js，两种都算入口
  return normalized.endsWith('apps/teamd/main.ts') || normalized.endsWith('apps/teamd/main.js');
}

if (isEntryPoint()) {
  const argv = process.argv.slice(2);
  const dataIndex = argv.indexOf('--data');
  const dataDir = dataIndex >= 0 ? argv[dataIndex + 1] : undefined;
  const cli = applyCliOverrides(loadConfig({ dataDir }), argv);
  createTeamd({
    dataDir: cli.dataDir,
    workspaceDir: cli.workspaceDir,
    port: cli.port,
    hubUrl: cli.hubUrl,
    computeEnabled: cli.computeEnabled,
    displayName: cli.displayName,
  })
    .start()
    .then((info) => {
      process.stdout.write(
        `teamd 已启动：${info.url}\n工作台：${info.url}/\n配置文件：${configPath(cli.dataDir)}\n`,
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(`teamd 启动失败：${(error as Error).message}\n`);
      process.exit(1);
    });
}
