/**
 * teamd 进程管理。
 *
 * 一级开关打开 ⇒ 平台进程要被拉起来；关掉 ⇒ 要停。这个模块只干这件事，
 * 不掺业务判断。
 *
 * 生命周期约定：
 *  - **优先接管**：如果我们准备用的端口上已经有一个活着的 teamd，且它服务的
 *    正是同一个工作区，就直接接管，不再起第二个（用户可能用 start-all.cmd
 *    手动起过）。
 *  - **一个进程一个工作区**：一期只允许一个工作区启用，所以端口固定复用，
 *    不做端口分配。
 *  - **随插件存亡**：插件卸载时杀掉子进程；子进程自己退出时清掉句柄，
 *    不会留下"以为还活着"的假状态。
 *
 * @module team-platform-plugin/teamd
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { exists, probeTeamd } from './util.js';
import { checkNodeVersion, resolveNodeBinary } from './node-bin.js';

/** 等待 teamd 就绪的最长时间（首次启动要建目录、开库，给足裕量）。 */
const START_TIMEOUT_MS = 20_000;
/** 轮询间隔。 */
const POLL_MS = 400;
/** 保留的 stderr/启动输出行数，供面板显示。 */
const TAIL_LINES = 40;

export class TeamdSupervisor {
  /**
   * @param {object} options
   * @param {string} options.repoPath team-platform 仓库根目录
   * @param {number} options.port teamd 监听端口
   * @param {(event: object) => void} [options.log] 结构化日志回调
   */
  constructor(options) {
    this.repoPath = options.repoPath;
    /** 真正用来跑 teamd 的 node（Electron 里 process.execPath 是 electron.exe，不能用） */
    this.nodeBinary = resolveNodeBinary(options);
    this.nodeVersion = checkNodeVersion(this.nodeBinary);
    this.port = Number(options.port) || 7788;
    /** 自定义数据目录（身份、配置、日志）；缺省用 teamd 自己的默认 `~/.team-platform`。 */
    this.dataDir = typeof options.dataDir === 'string' && options.dataDir !== '' ? options.dataDir : null;
    this.endpoint = `http://127.0.0.1:${this.port}`;
    this.log = options.log ?? (() => {});
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** 当前进程服务的工作区（接管时也能识别出来）。 */
    this.workspaceDir = null;
    /** 子进程输出尾部，出错时给用户看。 */
    this.tail = [];
    /** 是否是"接管"来的（不是我们起的，退出时不要杀）。 */
    this.adopted = false;
  }

  /** 记录一行输出，只保留尾部若干行。 */
  record(line) {
    const text = String(line ?? '').trimEnd();
    if (text === '') return;
    this.tail.push(text);
    if (this.tail.length > TAIL_LINES) this.tail.splice(0, this.tail.length - TAIL_LINES);
  }

  /** 端口上是否已经有活着的 teamd；活着则返回其 /api/status。 */
  async probe() {
    return probeTeamd(this.endpoint, 900);
  }

  /**
   * 轻量刷新归属：不启动进程，只探一下端口上有没有 teamd 正在服务这个工作区。
   *
   * 为什么需要它：用户可能用 `start-all.cmd` 手动起了 teamd，而插件自己不知道。
   * `agent/created` 里用一次 900ms 内的探测把这种情况补上，避免"明明起着却不注入"。
   *
   * @param {string} workspaceDir
   * @returns {Promise<{running: boolean, serving?: string}>}
   */
  async refresh(workspaceDir) {
    const desired = path.resolve(workspaceDir);
    const status = await this.probe();
    if (status === null) return { running: false };
    const serving = status?.workspaceDir;
    if (typeof serving !== 'string' || path.resolve(serving) !== desired) {
      return { running: false, serving: typeof serving === 'string' ? serving : undefined };
    }
    const ownedByUs = this.child !== null && !this.adopted;
    this.workspaceDir = desired;
    this.adopted = !ownedByUs;
    return { running: true };
  }

  /**
   * 确保平台已为本工作区运行。
   * @param {string} workspaceDir 工作区绝对路径
   * @returns {Promise<{ok: boolean, adopted?: boolean, error?: string, status?: unknown}>}
   */
  async ensureRunning(workspaceDir) {
    const desired = path.resolve(workspaceDir);

    // 1) 已经有活着的 teamd
    const status = await this.probe();
    if (status !== null) {
      const serving = status?.workspaceDir;
      if (typeof serving === 'string' && path.resolve(serving) === desired) {
        // 区分"我们自己起的"和"别人起的（用户手动跑的 / 上个进程遗留）"：
        // 只有后者才算接管，接管来的进程关闭时不能杀。
        const ownedByUs = this.child !== null && !this.adopted;
        this.workspaceDir = desired;
        this.adopted = !ownedByUs;
        return { ok: true, adopted: this.adopted, status };
      }
      // 端口被另一个工作区的 teamd 占着：一期只支持一个，明确报错而不是抢端口
      return {
        ok: false,
        error: `端口 ${this.port} 已被另一个工作区的 teamd 占用（服务目录：${serving ?? '未知'}）。\n一期同一时刻只允许一个工作区启用。如果那是用 start-all.cmd 手动起的，先运行 stop-all.cmd 再打开开关。`,
      };
    }

    // 2) 自己起一个
    return this.spawnFor(desired);
  }

  /** 启动子进程并等待健康检查通过。 */
  async spawnFor(workspaceDir) {
    const entryTs = path.join(this.repoPath, 'apps', 'teamd', 'main.ts');
    const entryJs = path.join(this.repoPath, 'apps', 'teamd', 'main.js');
    // 仓库内开发是 .ts；打包安装的 runtime 已预编译成 .js
    const entry = exists(entryTs) ? entryTs : entryJs;
    if (!exists(entry)) {
      return { ok: false, error: `找不到 teamd 入口：${entry}` };
    }
    this.tail = [];
    this.adopted = false;

    let child;
    try {
      // 顺序敏感：`--data` 会顺带把 workspaceDir 设成 data/work，`--workspace` 必须排在它后面
      const args = [];
      if (this.dataDir !== null) args.push('--data', this.dataDir);
      args.push('--workspace', workspaceDir, '--port', String(this.port));
      if (this.nodeVersion.ok !== true) {
        return { ok: false, error: this.nodeVersion.error ?? 'Node 环境不可用' };
      }
      child = spawn(this.nodeBinary, [entry, ...args], {
        cwd: this.repoPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, TEAM_PLATFORM_URL: this.endpoint },
      });
    } catch (error) {
      return { ok: false, error: `无法启动 teamd：${String(error?.message ?? error)}` };
    }

    this.child = child;
    this.workspaceDir = workspaceDir;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach((line) => this.record(line)));
    child.stderr?.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach((line) => this.record(line)));
    child.on('exit', (code, signal) => {
      this.record(`[teamd 已退出 code=${code ?? 'null'} signal=${signal ?? 'null'}]`);
      this.child = null;
      this.adopted = false;
      this.log({ event: 'teamd-exit', code, signal });
    });
    child.on('error', (error) => {
      this.record(`[teamd 启动失败 ${String(error?.message ?? error)}]`);
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.child === null) {
        // 进程已经挂了，没必要再等
        return { ok: false, error: this.describeFailure() };
      }
      const status = await this.probe();
      if (status !== null) {
        return { ok: true, adopted: false, status };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return { ok: false, error: `teamd 在 ${START_TIMEOUT_MS / 1000}s 内没有就绪。\n${this.describeFailure()}` };
  }

  /** 拼接一段可读的失败原因（含子进程输出尾部）。 */
  describeFailure() {
    const lines = this.tail.slice(-15);
    if (lines.length === 0) return '（teamd 没有输出任何信息，可能是 node 版本或路径问题）';
    return `teamd 输出：\n${lines.join('\n')}`;
  }

  /** 停掉我们自己起的 teamd。接管来的进程不动（那是用户的）。 */
  async stop() {
    if (this.adopted) {
      this.adopted = false;
      this.workspaceDir = null;
      return { ok: true, skipped: true };
    }
    const child = this.child;
    this.child = null;
    this.workspaceDir = null;
    if (child === null || child.exitCode !== null) return { ok: true };
    await new Promise((resolve) => {
      const done = () => resolve(undefined);
      child.once('exit', done);
      try {
        child.kill();
      } catch {
        done();
      }
      setTimeout(done, 5000);
    });
    return { ok: true };
  }

  /** 当前状态快照（不阻塞、不探测网络）。 */
  snapshot() {
    return {
      running: this.child !== null || this.adopted,
      managed: !this.adopted && this.child !== null,
      adopted: this.adopted,
      port: this.port,
      endpoint: this.endpoint,
      workspaceDir: this.workspaceDir,
    };
  }
}
