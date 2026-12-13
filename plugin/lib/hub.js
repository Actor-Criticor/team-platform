/**
 * Hub 进程管理。
 *
 * Hub 是「事件中转站」：只转发不裁决，跨机同步与事件广播都靠它。单机模式下
 * 没有 Hub 也能本地提交，但同步状态会一直是 disconnected——用户看到的就是
 * 「数据在，但同步是断的」。所以平台启动时顺手把 Hub 也拉起来，跟 teamd 同生共死。
 *
 * 与 teamd 相同的两条规矩：
 *  - **优先接管**：端口上已经有活着的 Hub 就直接用，不起第二个（可能是 start-all.cmd 起的）。
 *  - **随插件存亡**：自己起的进程卸载时杀掉；接管来的不动。
 *
 * @module team-platform-plugin/hub
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { exists } from './util.js';
import { checkNodeVersion, resolveNodeBinary } from './node-bin.js';

/** 等待 Hub 就绪的最长时间。 */
const START_TIMEOUT_MS = 10_000;
const POLL_MS = 250;
const TAIL_LINES = 20;

export class HubSupervisor {
  /**
   * @param {object} options
   * @param {string} options.repoPath team-platform 仓库根目录
   * @param {number} options.port Hub 端口（默认 7301）
   * @param {(event: object) => void} [options.log]
   */
  constructor(options) {
    this.repoPath = options.repoPath;
    this.nodeBinary = resolveNodeBinary(options);
    this.nodeVersion = checkNodeVersion(this.nodeBinary);
    this.port = Number(options.port) || 7301;
    this.endpoint = `http://127.0.0.1:${this.port}`;
    this.log = options.log ?? (() => {});
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    this.adopted = false;
    this.tail = [];
  }

  record(line) {
    const text = String(line ?? '').trimEnd();
    if (text === '') return;
    this.tail.push(text);
    if (this.tail.length > TAIL_LINES) this.tail.splice(0, this.tail.length - TAIL_LINES);
  }

  /** Hub 是否活着（`GET /health`）。 */
  async probe() {
    try {
      const response = await fetch(`${this.endpoint}/health`, {
        signal: AbortSignal.timeout(900),
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return false;
      await response.text();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 确保 Hub 在跑。已经有一个（不管是自己起的还是别人起的）就接管。
   * @returns {Promise<{ok: boolean, adopted?: boolean, error?: string}>}
   */
  async ensureRunning() {
    if (await this.probe()) {
      const ownedByUs = this.child !== null;
      this.adopted = !ownedByUs;
      return { ok: true, adopted: this.adopted };
    }
    return this.spawnHub();
  }

  async spawnHub() {
    const entryTs = path.join(this.repoPath, 'packages', 'hub', 'main.ts');
    const entryJs = path.join(this.repoPath, 'packages', 'hub', 'main.js');
    const entry = exists(entryTs) ? entryTs : entryJs;
    if (!exists(entry)) {
      return { ok: false, error: `找不到 Hub 入口：${entry}` };
    }
    this.tail = [];
    this.adopted = false;
    let child;
    try {
      if (this.nodeVersion.ok !== true) {
        return { ok: false, error: this.nodeVersion.error ?? 'Node 环境不可用' };
      }
      child = spawn(this.nodeBinary, [entry, '--port', String(this.port)], {
        cwd: this.repoPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      return { ok: false, error: `无法启动 Hub：${String(error?.message ?? error)}` };
    }
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach((line) => this.record(line)));
    child.stderr?.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach((line) => this.record(line)));
    child.on('exit', (code) => {
      this.record(`[hub 已退出 code=${code ?? 'null'}]`);
      this.child = null;
      this.adopted = false;
      this.log({ event: 'hub-exit', code });
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.child === null) {
        return { ok: false, error: `Hub 启动后立即退出：\n${this.tail.slice(-10).join('\n')}` };
      }
      if (await this.probe()) return { ok: true, adopted: false };
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return { ok: false, error: `Hub 在 ${START_TIMEOUT_MS / 1000}s 内没有就绪` };
  }

  /** 停掉自己起的 Hub；接管来的不动。 */
  async stop() {
    if (this.adopted) {
      this.adopted = false;
      return { ok: true, skipped: true };
    }
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null) return { ok: true };
    await new Promise((resolve) => {
      const done = () => resolve(undefined);
      child.once('exit', done);
      try {
        child.kill();
      } catch {
        done();
      }
      setTimeout(done, 4000);
    });
    return { ok: true };
  }

  snapshot() {
    return {
      running: this.child !== null || this.adopted,
      managed: !this.adopted && this.child !== null,
      adopted: this.adopted,
      port: this.port,
      endpoint: this.endpoint,
    };
  }
}
