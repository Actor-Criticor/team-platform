/**
 * dsh-plugin-team-platform —— DSH 宿主侧插件。
 *
 * # 它解决的问题
 *
 * 平台能力（团队工具 + 身份卡）**只应该出现在属于团队项目的工作区里的会话**。
 * 别的会话不能多出工具、不能多出上下文，也不该有人要手动"加入平台"。
 *
 * # 判定规则（唯一的判定点）
 *
 * 会话的 `cwd` 向上找最近的、带 `.team/enabled` 的目录 ⇒ 那就是它的团队工作区。
 * 该目录同时要有 `.team/project.json`（项目绑定，teamd 写）才算真正激活。
 * 找不到就什么都不做——不注入、不注册工具、不报错。
 *
 * 为什么用"向上找标记文件"而不是查 DSH 的工作区注册表：
 *  - 会话完全可以在工作区的子目录里（`项目/论文/`），向上找天然覆盖这种；
 *  - 判定不依赖任何 DSH 内部数据，可单测、可离线推演；
 *  - 工作区注册表只用来**给面板列清单**，缺了也不影响功能。
 *
 * # 二级开关
 *
 * 一级开关 = 这个 bundle 在 DSH Plugins 页里是否启用（DSH 自己管）。
 * 二级开关 = `<工作区>/.team/enabled` 标记文件。打开它，插件会把 teamd 拉起来、
 * 让该工作区的会话带团队能力；关掉它，进程停、工具撤、注入停。
 *
 * # 与团队平台进程的关系
 *
 * 插件**从不阻塞会话创建**：`agent/created` 里只做"查状态"，绝不在那里等进程启动。
 * 进程启停由面板开关和启动时的自动恢复负责，完成后会回头补齐所有活着会话的能力。
 *
 * @module team-platform-plugin
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
  disableWorkspace,
  enableWorkspace,
  isWorkspaceEnabled,
  matchWorkspace,
  readProjectBinding,
  workspaceIsActive,
} from './lib/binding.js';
import { buildComputeNotice, buildIdentityCard, formatSessionCard } from './lib/card.js';
import { registerRoutes } from './lib/routes.js';
import { HubSupervisor } from './lib/hub.js';
import { TeamdSupervisor } from './lib/teamd.js';
import { createTeamTools } from './lib/tools.js';
import { exists, probeTeamd, requestJson, appendLine, readTailLines } from './lib/util.js';

/** Cordis 插件名。 */
export const name = 'team-platform';

/** 插件版本；浏览器面板会显示它，用来确认"看到的是不是新包"。 */
export const PLUGIN_VERSION = '0.4.4';

/** 需要的服务。`tools` 用来做作用域注册；缺了就不激活。 */
export const inject = ['systemPrompt', 'tools'];

/** 插件自身所在目录，用于反推 team-platform 仓库根。 */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * 解析 teamd 运行时的根目录：
 *  - 打包安装（npm/tgz）：插件自带 `runtime/`（apps + packages）
 *  - 仓库内开发：插件在 `<repo>/plugin`，回退用上一级
 *  - 可用配置项 `repoPath` 显式覆盖
 */
function resolveRuntimeRepoPath(config) {
  if (typeof config.repoPath === 'string' && config.repoPath.trim() !== '') {
    return path.resolve(config.repoPath);
  }
  // 1) 仓库内开发布局：<repo>/plugin → 用仓库根（改代码立即生效）
  const devRepo = path.resolve(PLUGIN_DIR, '..');
  try {
    if (fs.existsSync(path.join(devRepo, 'apps', 'teamd', 'main.ts'))) return devRepo;
  } catch {
    // 忽略
  }
  // 2) 打包安装（npm/tgz）：插件自带 runtime/
  return path.join(PLUGIN_DIR, 'runtime');
}

/** 浏览器侧诊断日志落盘位置（仓库内，方便直接打开看）。 */
const CLIENT_LOG_RELATIVE = path.join('.logs', 'client.log');

/** 默认配置。 */
const DEFAULT_CONFIG = {
  enabled: true,
  /** teamd 端口；一期一个端口一个工作区。 */
  port: 7788,
  /** Hub 端口；跨机同步与事件广播的中转站。 */
  hubPort: 7301,
  /** 注入卡片在系统提示里的顺序。 */
  order: 120,
  /** 卡片是否附未读摘要。 */
  includeInbox: true,
  /** 轮次结束是否自动抽取台账。 */
  capture: true,
  /** 卡片长度预算（字符）。 */
  maxCardChars: 2000,
  /** 可选：指定用来跑 teamd 的 node 可执行文件（Electron/多版本 Node 时用）。 */
  nodePath: '',
  /** DSH 启动时是否自动把已启用工作区的 teamd 拉起来（测试里会关掉）。 */
  autoResume: true,
  /** 失败时的诊断日志（按原因 60s 节流）。 */
  diagnostics: true,
};

/** 向上找团队工作区时最多爬几层，防止在超深目录里无谓遍历。 */
const MAX_WALK_UP = 8;

/**
 * `agent/created` 的 source 有 startup / resume / clear / compact。
 * 以前这里跳过 resume/compact，怕身份卡重复；但 DSH 的 runtime context 是**按 agent 注册**的
 * （新 agent 必须重新安装），跳过会导致：旧会话（建会话时团队开关还没开/插件还没装）
 * 恢复后永远拿不到身份卡和 team_* 工具，表现为"AI 不知道有这个平台"。
 * 现在所有来源都安装；重复时由 DSH 的 runtime-context 快照机制处理。
 */

/** 一轮采集到的最少字符数，太短不值得进台账。 */
const MIN_CAPTURE_CHARS = 20;

function normalizeConfig(raw) {
  return { ...DEFAULT_CONFIG, ...(raw ?? {}) };
}

/**
 * 从会话工作目录向上找最近的团队工作区。
 *
 * 注意：这里只看 `.team/enabled`（二级开关）。是否"真正激活"还要看项目绑定，
 * 由调用方用 {@link workspaceIsActive} 判定。
 *
 * @param {string|undefined} cwd 会话工作目录
 * @returns {string|null} 团队工作区绝对路径
 */
export function findTeamWorkspace(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  let current = path.resolve(cwd);
  for (let depth = 0; depth <= MAX_WALK_UP; depth += 1) {
    if (isWorkspaceEnabled(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/** 诊断日志节流：同一原因 60s 内只打一条，避免刷屏。 */
function makeDiagnostics(config) {
  const lastAt = new Map();
  return (reason, extra) => {
    if (!config.diagnostics) return;
    const now = Date.now();
    if (now - (lastAt.get(reason) ?? 0) < 60_000) return;
    lastAt.set(reason, now);
    try {
      console.warn(
        JSON.stringify({
          ts: new Date(now).toISOString(),
          level: 'warn',
          module: 'team-platform:plugin',
          msg: '团队能力未接入',
          reason,
          ...extra,
        }),
      );
    } catch {
      // 日志本身失败不影响会话
    }
  };
}

/** 从消息内容里取纯文本。 */
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : (block?.text ?? '')))
      .filter((text) => typeof text === 'string' && text.length > 0)
      .join('\n');
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

/** 只认人类直接输入；`agent.inject()` 合成的上下文不进台账。 */
function isHumanPrompt(source) {
  if (source === undefined || source === null) return true;
  return source.kind === 'user';
}

/* ============================== 插件本体 ============================== */

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} rawConfig 插件配置行
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return;

  const repoPath = resolveRuntimeRepoPath(config);
  const warn = makeDiagnostics(config);
  const supervisor = new TeamdSupervisor({
    nodePath: typeof config.nodePath === 'string' ? config.nodePath : '',
    repoPath,
    port: Number(config.port) || DEFAULT_CONFIG.port,
    dataDir: typeof config.dataDir === 'string' ? config.dataDir : undefined,
    log: (event) => warn(`teamd:${event.event}`, event),
  });
  const hub = new HubSupervisor({
    repoPath,
    port: Number(config.hubPort) || DEFAULT_CONFIG.hubPort,
    log: (event) => warn(`hub:${event.event}`, event),
  });
  const endpoint = supervisor.endpoint;
  const tools = createTeamTools({ endpoint });

  /** 活着且被接入的会话：sessionId → { agent, workspaceDir, disposers, applied } */
  const live = new Map();
  /** 已通过会话通知/身份卡告诉过 AI 的算力征集：sessionId → Set<requestId> */
  const computeNotified = new Map();
  /** 每轮采集缓冲：sessionId → { user[], assistant[] } */
  const buffers = new Map();
  /** 浏览器侧最近上报的诊断事件（面板可见 + 落盘）。 */
  const clientEvents = [];
  const clientLogFile = path.join(repoPath, CLIENT_LOG_RELATIVE);
  /** 最近一次开关操作的结果，供面板显示。 */
  let lastError = null;

  /**
   * 收下浏览器侧的一条诊断事件。
   * 面板打不开、或打开后是空白，这类问题在宿主日志里看不见，只能由浏览器自己报。
   */
  function logClient(entry) {
    const record = {
      ts: new Date().toISOString(),
      ...(entry !== null && typeof entry === 'object' ? entry : { step: String(entry) }),
    };
    clientEvents.push(record);
    if (clientEvents.length > 50) clientEvents.splice(0, clientEvents.length - 50);
    appendLine(clientLogFile, JSON.stringify(record));
    if (config.diagnostics && record.level === 'error') {
      try {
        console.warn(JSON.stringify({ module: 'team-platform:client', ...record }));
      } catch {
        // 忽略
      }
    }
  }

  /** 自动恢复（启动时拉起 teamd）是否已结束，`agent/created` 会短等一下它。 */
  let resumeSettled = false;
  let resolveResume = () => {};
  const resumeReady = new Promise((resolve) => {
    resolveResume = resolve;
  });

  /* ---------------------------- 工作区清单 ---------------------------- */

  /** 列 DSH 工作区（面板用）；注册表不可用时退回"只列当前启用的"。 */
  function listWorkspaces() {
    const registry = ctx.get?.('workspaceRegistry');
    const fromRegistry = [];
    if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
      for (const workspace of registry.list()) {
        fromRegistry.push({ path: workspace.path, title: workspace.title });
      }
    }
    const seen = new Set(fromRegistry.map((item) => item.path));
    // 注册表里没有、但已经被手工启用过的目录也要露出来，否则用户没法关掉它
    for (const workspaceDir of enabledWorkspacesOnDisk(fromRegistry.map((item) => item.path))) {
      if (!seen.has(workspaceDir)) {
        fromRegistry.push({ path: workspaceDir, title: path.basename(workspaceDir) || workspaceDir });
        seen.add(workspaceDir);
      }
    }
    return fromRegistry.map((item) => {
      const binding = readProjectBinding(item.path);
      return {
        path: item.path,
        title: item.title,
        enabled: isWorkspaceEnabled(item.path),
        bound: binding !== null,
        projectId: binding?.projectId ?? null,
        projectName: binding?.name ?? null,
        active: supervisor.workspaceDir !== null && samePath(supervisor.workspaceDir, item.path),
      };
    });
  }

  /**
   * 找出磁盘上已经启用的工作区。优先用注册表路径；注册表为空时，
   * 至少把"当前 supervisor 服务的工作区"算进去。
   */
  function enabledWorkspacesOnDisk(knownPaths) {
    const result = [];
    for (const candidate of knownPaths) {
      if (isWorkspaceEnabled(candidate)) result.push(candidate);
    }
    if (supervisor.workspaceDir !== null && !result.some((item) => samePath(item, supervisor.workspaceDir))) {
      result.push(supervisor.workspaceDir);
    }
    return result;
  }

  /* ------------------------------ 会话接入 ----------------------------- */

  /** 撤掉某个会话身上的团队能力。 */
  function teardown(entry) {
    if (entry === undefined) return;
    for (const dispose of entry.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 释放失败不影响会话
      }
    }
    entry.applied = false;
  }

  /**
   * 把团队能力（身份卡 + 工具）装到某个会话上。
   * 只会在 teamd 已就绪时成功；teamd 没起来就什么都不做，等恢复后补。
   */
  async function applyToAgent(agent) {
    const sessionId = agent?.session?.id;
    if (sessionId === undefined) return;
    const entry = live.get(sessionId);
    if (entry === undefined) return;

    const cwd = agent.session?.header?.cwd;
    const workspaceDir = findTeamWorkspace(cwd);
    entry.workspaceDir = workspaceDir;

    if (workspaceDir === null || !workspaceIsActive(workspaceDir)) {
      teardown(entry);
      return;
    }
    // teamd 必须正在服务这个工作区，否则不注入（避免注入了却没有可用工具）
    let snapshot = supervisor.snapshot();
    if (!snapshot.running) {
      // 用户可能是用 start-all.cmd 手动起的：探测一次，别漏接
      await supervisor.refresh(workspaceDir);
      snapshot = supervisor.snapshot();
    }
    if (!snapshot.running || snapshot.workspaceDir === null || !samePath(snapshot.workspaceDir, workspaceDir)) {
      teardown(entry);
      return;
    }
    if (entry.applied) return;

    // 1) 注入身份卡
    let card = '';
    try {
      // 只用 /api/health（轻量）拼身份卡：/api/status 会带上整份变更清单，
      // 在几千文件的工作区上是明显浪费，而身份卡根本不需要变更清单。
      const health = await requestJson(endpoint, '/api/health', { timeoutMs: 1500 });
      const inbox = config.includeInbox
        ? await requestJson(endpoint, '/api/inbox', { timeoutMs: 1500 }).catch(() => null)
        : null;
      const projectId = health?.projectId;
      let members = [];
      if (typeof projectId === 'string' && projectId !== '') {
        const payload = await requestJson(endpoint, `/api/projects/${projectId}/members`, {
          timeoutMs: 1500,
        }).catch(() => null);
        members = payload?.members ?? [];
      }
      const identity = buildIdentityCard({
        status: {
          project:
            typeof projectId === 'string' && projectId !== ''
              ? { projectId, name: health?.projectName ?? '' }
              : null,
          node: {
            displayName: health?.displayName ?? '成员',
            memberId: health?.memberId ?? 'm_unknown',
          },
        },
        members,
        workspaceDir,
        toolNames: tools.map((tool) => tool.name),
      });
      card = formatSessionCard(identity, inbox, Number(config.maxCardChars) || DEFAULT_CONFIG.maxCardChars);
      // 身份卡里已经写明待处理的算力征集；记下来，避免同一个请求再被异步通知重复注入
      if (Array.isArray(inbox?.compute?.requests)) {
        let seen = computeNotified.get(sessionId);
        if (seen === undefined) {
          seen = new Set();
          computeNotified.set(sessionId, seen);
        }
        for (const request of inbox.compute.requests) {
          if (typeof request?.requestId === 'string') seen.add(request.requestId);
        }
      }
    } catch (error) {
      warn('card-fetch-failed', { error: String(error?.message ?? error) });
    }

    const scoped = agent.ctx;
    const disposers = [];
    if (card !== '' && typeof scoped?.systemPrompt?.context === 'function') {
      disposers.push(
        scoped.systemPrompt.context({
          name: 'team-platform:session-card',
          order: Number(config.order) || DEFAULT_CONFIG.order,
          text: card,
        }),
      );
    }
    // 2) 注册工具（作用域注册 ⇒ 只有这个会话看得见）
    if (typeof scoped?.tools?.register === 'function') {
      for (const tool of tools) {
        try {
          disposers.push(scoped.tools.register(tool));
        } catch (error) {
          warn('tool-register-failed', { tool: tool.name, error: String(error?.message ?? error) });
        }
      }
    }
    entry.disposers = disposers;
    entry.applied = true;
  }

  /** 重新评估所有活着的会话（开关变化、teamd 启停后调用）。 */
  async function syncAllAgents() {
    for (const entry of live.values()) {
      try {
        await applyToAgent(entry.agent);
      } catch (error) {
        warn('sync-agent-failed', { error: String(error?.message ?? error) });
      }
    }
  }

  /**
   * 把新到的算力征集递到正在运行的 team 会话里。
   *
   * 只调用 `agent.inject()`（不唤醒）：会话空闲时它会在下一次主人发消息/恢复时进入模型上下文；
   * 绝不替用户自动开一轮模型调用。没有正在运行的 team 会话时不会发生任何事——请求仍留在
   * teamd 消息中心，等主人开工作台或在下次新会话的身份卡里出现。
   */
  async function notifyComputeRequests() {
    if (live.size === 0) return;
    const snapshot = supervisor.snapshot();
    if (!snapshot.running || snapshot.workspaceDir === null) return;
    let center = null;
    try {
      center = await requestJson(endpoint, '/api/center', { timeoutMs: 2500 });
    } catch {
      return;
    }
    const requests = Array.isArray(center?.compute?.requestsForMe)
      ? center.compute.requestsForMe.filter((item) => item?.status === 'pending')
      : [];
    if (requests.length === 0) return;
    for (const [sessionId, entry] of live) {
      if (entry.applied !== true || entry.workspaceDir === null) continue;
      if (!samePath(entry.workspaceDir, snapshot.workspaceDir)) continue;
      if (typeof entry.agent?.inject !== 'function') continue;
      let seen = computeNotified.get(sessionId);
      if (seen === undefined) {
        seen = new Set();
        computeNotified.set(sessionId, seen);
      }
      for (const request of requests) {
        if (typeof request.requestId !== 'string' || seen.has(request.requestId)) continue;
        try {
          const notice = buildComputeNotice(request);
          entry.agent.inject({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: notice }],
            source: {
              kind: 'runtime-context',
              form: 'snapshot',
              sections: [{ name: 'team-platform:compute-request', text: notice }],
            },
          });
          seen.add(request.requestId);
        } catch (error) {
          warn('compute-notify-failed', { error: String(error?.message ?? error) });
        }
      }
    }
  }

  /* ------------------------------ 二级开关 ----------------------------- */

  /** 面板状态快照。 */
  async function getState() {
    let snapshot = supervisor.snapshot();
    if (!snapshot.running) {
      // 也许用户手动起了 teamd：对着已启用的工作区探测一次，让面板显示真实状态
      for (const candidate of listWorkspaces()) {
        if (candidate.enabled !== true) continue;
        await supervisor.refresh(candidate.path);
        if (supervisor.snapshot().running) break;
      }
      snapshot = supervisor.snapshot();
    }
    const workspaces = listWorkspaces();
    const activePath = snapshot.workspaceDir;
    const binding = activePath === null ? null : readProjectBinding(activePath);
    let projectName = binding?.name ?? null;
    let healthy = false;
    if (snapshot.running) {
      const health = await probeTeamd(endpoint, 900);
      healthy = health !== null;
      projectName = health?.projectName ?? projectName;
    }
    // Hub 只在平台运行时有意义；探一下让面板能显示"同步到底是通还是断"
    const hubSnapshot = hub.snapshot();
    const hubHealthy = hubSnapshot.running || snapshot.running ? await hub.probe() : false;
    return {
      ok: true,
      version: PLUGIN_VERSION,
      repoPath,
      diagnostics: {
        workspaceRegistryAvailable:
          typeof ctx.get?.('workspaceRegistry')?.list === 'function',
        clientLogFile,
        clientEvents: clientEvents.slice(-10),
        clientLogTail: readTailLines(clientLogFile, 10),
      },
      teamd: {
        running: snapshot.running,
        healthy,
        adopted: snapshot.adopted,
        port: snapshot.port,
        workspaceDir: snapshot.workspaceDir,
      },
      hub: {
        running: hubSnapshot.running || hubHealthy,
        healthy: hubHealthy,
        adopted: hubSnapshot.adopted,
        port: hubSnapshot.port,
      },
      active:
        activePath === null
          ? null
          : {
              workspaceDir: activePath,
              projectId: binding?.projectId ?? null,
              projectName,
              workbenchUrl: `http://127.0.0.1:${snapshot.port}/`,
            },
      workspaces,
      /** 当前已接入的会话（排障用：applied=true 才表示身份卡 + team_* 工具装上了） */
      sessions: [...live.values()].map((entry) => ({
        workspaceDir: entry.workspaceDir,
        applied: entry.applied,
      })),
      error: lastError,
    };
  }

  /**
   * 开关某个工作区。
   * @param {{path?: string, enabled?: boolean}} input
   */
  async function toggleWorkspace(input) {
    // 新的一次操作开始，旧的错误提示就作废，避免用户看到已经过期的红条
    lastError = null;
    const workspacePath = typeof input.path === 'string' ? path.resolve(input.path) : '';
    if (workspacePath === '' || !exists(workspacePath)) {
      return { ok: false, error: `工作区目录不存在：${input.path ?? '(空)'}` };
    }
    const enable = input.enabled === true;
    const current = supervisor.workspaceDir;

    if (!enable) {
      disableWorkspace(workspacePath);
      if (current !== null && samePath(current, workspacePath)) {
        await supervisor.stop();
        await hub.stop();
      }
      lastError = null;
      await syncAllAgents();
      return { ok: true, ...(await getState()) };
    }

    // 一期只允许一个工作区启用：切到这里之前先关掉别的
    for (const other of enabledWorkspacesOnDisk(listWorkspaces().map((item) => item.path))) {
      if (!samePath(other, workspacePath)) disableWorkspace(other);
    }
    enableWorkspace(workspacePath);

    const result = await supervisor.ensureRunning(workspacePath);
    if (!result.ok) {
      lastError = result.error ?? 'teamd 启动失败';
      disableWorkspace(workspacePath);
      await syncAllAgents();
      return { ok: false, error: lastError, ...(await getState()) };
    }
    // Hub 是同步的中转站；起不来不算平台失败（单机仍可本地提交），但要让面板看得到
    const hubResult = await hub.ensureRunning().catch((error) => ({
      ok: false,
      error: String(error?.message ?? error),
    }));
    if (hubResult.ok !== true) {
      warn('hub-start-failed', { error: hubResult.error });
    }
    lastError = null;
    await syncAllAgents();
    return { ok: true, ...(await getState()) };
  }

  /* --------------------------- 启动时自动恢复 --------------------------- */

  function autoResume() {
    if (!config.autoResume) {
      resumeSettled = true;
      resolveResume();
      return;
    }
    const candidates = enabledWorkspacesOnDisk(listWorkspaces().map((item) => item.path));
    const target = candidates.find((item) => readProjectBinding(item) !== null) ?? candidates[0];
    if (target === undefined) {
      resumeSettled = true;
      resolveResume();
      return;
    }
    void supervisor
      .ensureRunning(target)
      .then(async (result) => {
        if (!result.ok) {
          lastError = result.error ?? 'teamd 启动失败';
          warn('auto-resume-failed', { error: lastError });
          return;
        }
        // Hub 失败不阻断平台：单机仍然可以本地提交，只是同步保持 disconnected
        const hubResult = await hub.ensureRunning().catch((error) => ({
          ok: false,
          error: String(error?.message ?? error),
        }));
        if (hubResult.ok !== true) warn('hub-start-failed', { error: hubResult.error });
        await syncAllAgents();
      })
      .catch((error) => {
        lastError = String(error?.message ?? error);
        warn('auto-resume-failed', { error: lastError });
      })
      .finally(() => {
        resumeSettled = true;
        resolveResume();
      });
  }

  /** resumeSettled 之前给一点等待，避免启动瞬间创建的会话漏接；有上限。 */
  async function waitResumeBriefly(timeoutMs = 2500) {
    if (resumeSettled) return;
    await Promise.race([
      resumeReady,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        if (typeof timer?.unref === 'function') timer.unref();
      }),
    ]);
  }

  /* ------------------------------ 台账采集 ----------------------------- */

  const bufferOf = (sessionId) => {
    let buf = buffers.get(sessionId);
    if (buf === undefined) {
      buf = { user: [], assistant: [] };
      buffers.set(sessionId, buf);
    }
    return buf;
  };

  /** 轮次结束把这一轮的结论抽成台账条目（走 teamd 的规则分类器，平台侧零模型调用）。 */
  async function flushLedger(agent) {
    if (!config.capture) return;
    const sessionId = agent?.session?.id;
    if (sessionId === undefined) return;
    const entry = live.get(sessionId);
    if (entry === undefined || entry.applied !== true) return;
    const buf = buffers.get(sessionId);
    if (buf === undefined) return;
    buffers.delete(sessionId);

    const text = [...buf.user, ...buf.assistant].join('\n').trim();
    if (text.length < MIN_CAPTURE_CHARS) return;

    try {
      // 轻量心跳拿 projectId 与基线快照号；不要用 /api/status
      const health = await requestJson(endpoint, '/api/health', { timeoutMs: 1500 });
      const projectId = health?.projectId;
      if (typeof projectId !== 'string' || projectId === '') return;
      const snapshotId = health?.baselineSnapshotId;
      // 架构硬规则：无引用的结论不得进台账
      if (typeof snapshotId !== 'string' || snapshotId === '') return;
      await requestJson(endpoint, `/api/projects/${projectId}/ledger/auto`, {
        method: 'POST',
        body: { text, refs: [`snap:${snapshotId}`] },
        timeoutMs: 5000,
      });
    } catch {
      // 台账是增强项，失败不阻塞轮次
    }
  }

  /* ------------------------------ 事件接线 ----------------------------- */

  ctx.on('session/event', (session, event) => {
    if (session?.id === undefined || event === undefined) return;
    const buf = bufferOf(session.id);
    if (event.type === 'user/message') {
      if (!isHumanPrompt(event.data?.source)) return;
      const text = textOfContent(event.data?.content);
      if (text !== '') buf.user.push(text);
      return;
    }
    if (event.type === 'assistant/message') {
      const text = textOfContent(event.data?.content);
      if (text !== '') buf.assistant.push(text);
    }
  });

  ctx.on('agent/created', async ({ agent }) => {
    const sessionId = agent?.session?.id;
    if (sessionId === undefined) return;
    buffers.delete(sessionId);
    live.set(sessionId, { agent, workspaceDir: null, disposers: [], applied: false });
    await waitResumeBriefly();
    await applyToAgent(agent);
  });

  ctx.on('agent/turn-stopping', async ({ agent }) => {
    await flushLedger(agent);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.session?.id;
    if (sessionId === undefined) return;
    buffers.delete(sessionId);
    computeNotified.delete(sessionId);
    const entry = live.get(sessionId);
    teardown(entry);
    live.delete(sessionId);
  });

  /* ------------------------------ 面板路由 ----------------------------- */

  /**
   * 生成邀请包（给 DSH 面板工具栏的「邀请队友」按钮用）。
   * 浏览器不能直连 teamd（跨源），所以由 Host 转发一次。
   */
  async function getInvite() {
    const health = await requestJson(endpoint, '/api/health', { timeoutMs: 2500 });
    const projectId = health?.projectId;
    if (typeof projectId !== 'string' || projectId === '') {
      throw new Error('这个工作区还没有加入项目：先在工作台里建项目或粘贴邀请包');
    }
    const data = await requestJson(endpoint, `/api/projects/${projectId}/invite`, {
      method: 'POST',
      body: {},
      timeoutMs: 5000,
    });
    const invite = data?.invite;
    if (typeof invite !== 'string' || invite === '') throw new Error('teamd 没有返回邀请包');
    return { invite, projectId, projectName: health?.projectName ?? null };
  }

  /** 侧边栏红点用的未读数（轻量缓存，避免每次图标轮询都打 teamd）。 */
  let unreadCache = { at: 0, value: 0, hasNew: false };
  async function getUnread() {
    const now = Date.now();
    if (now - unreadCache.at < 800) return { unread: unreadCache.value, hasNew: unreadCache.hasNew === true };
    try {
      const center = await requestJson(endpoint, '/api/center', { timeoutMs: 2500 });
      const unread = Number(center?.unread ?? 0);
      // 红点看 hasNew（进入工作台后确认过就不再亮），不看未读条数
      unreadCache = {
        at: now,
        value: Number.isFinite(unread) ? unread : 0,
        hasNew: center?.hasNew === true,
      };
      return { unread: unreadCache.value, hasNew: unreadCache.hasNew === true };
    } catch {
      return { unread: unreadCache.value, hasNew: unreadCache.hasNew === true };
    }
  }

  // webServer 只有在 Web 部署里才有；没有就退化成"只能用命令行/进程状态"
  ctx.inject?.(['webServer'], (webCtx) => {
    const dispose = registerRoutes(webCtx, {
      getState,
      toggle: toggleWorkspace,
      logClient,
      invite: getInvite,
      unread: getUnread,
    });
    webCtx.effect(() => dispose, 'team-platform: panel routes');
  });

  /* ------------------------------ 收尾工作 ----------------------------- */

  // Cordis 的清理走 effect 返回的 disposer，**没有 `dispose` 事件**。
  // 早期版本写 `ctx.on('dispose')`，那个回调永远不会触发，teamd 子进程会泄漏。
  // 算力征集到达时递到正在运行的 team 会话；只 inject 不唤醒（不自动消耗模型调用）
  const computeNotifyTimer = setInterval(() => {
    void notifyComputeRequests().catch(() => undefined);
  }, 4000);
  if (typeof computeNotifyTimer.unref === 'function') computeNotifyTimer.unref();

  const cleanup = () => {
    clearInterval(computeNotifyTimer);
    for (const entry of live.values()) teardown(entry);
    live.clear();
    buffers.clear();
    computeNotified.clear();
    void supervisor.stop();
    void hub.stop();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'team-platform: cleanup');
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup);
  }

  // 启动时自动恢复（不阻塞 DSH 启动）
  autoResume();
}

/** 路径比较（Windows 大小写不敏感）。 */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export { matchWorkspace };
