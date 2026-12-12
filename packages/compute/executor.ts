/**
 * 任务代持：在本机起进程、心跳、优雅停止、强杀。
 * Windows 无挂起能力：可中断任务只能靠任务自己写 checkpoint。
 */
import { createHash } from 'node:crypto';
import { diskFreeBytes, sleep } from '../platform/file.ts';
import {
  canSuspendProcess,
  isProcessAlive,
  killTree,
  PlatformError,
  spawnProcess,
  suspendProcess,
  type ProcessHandle,
} from '../platform/process.ts';
import { createLogger, silentLogger } from '../core/log.ts';
import type { Logger } from '../protocol/contracts.ts';
import { guardResources, type ComputeLimits } from './state.ts';

export type JobSpec = {
  jobId: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 未声明按不可中断处理 */
  interruptible?: boolean;
  /** 预计耗时（毫秒），用于租期评估 */
  expectedMs?: number;
  /** 硬超时，超时强杀 */
  timeoutMs?: number;
  /** 估算占用，用于护栏与界面展示 */
  estimate?: { cpuPercent: number; memoryPercent: number };
  /** 预估 GPU 占用百分比（可选，界面展示用） */
  gpuPercent?: number;
};

export type JobStatus = 'running' | 'done' | 'failed' | 'killed' | 'paused';

export type JobRecord = {
  jobId: string;
  nodeId: string;
  command: string;
  pid: number;
  status: JobStatus;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  outputHash: string | null;
  outputTail: string;
  interruptible: boolean;
  checkpointNote: string | null;
  /** 接单时声明的资源估算（界面展示） */
  estimate: { cpuPercent: number; memoryPercent: number } | null;
  /** GPU 占用百分比（未声明为 null） */
  gpuPercent: number | null;
};

const MAX_OUTPUT_CHARS = 64 * 1024;

export class Executor {
  private nodeId: string;
  private limits: ComputeLimits;
  private log: Logger;
  private jobs = new Map<string, JobRecord>();
  private handles = new Map<string, ProcessHandle>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: { nodeId: string; limits: ComputeLimits; log?: Logger }) {
    this.nodeId = options.nodeId;
    this.limits = options.limits;
    this.log = options.log ?? silentLogger();
  }

  /** 启动一个任务；返回时可拿到 pid，完成信息通过 wait 获取。 */
  async run(spec: JobSpec): Promise<JobRecord> {
    const guard = guardResources({
      cpuPercent: spec.estimate?.cpuPercent ?? 0,
      memoryPercent: spec.estimate?.memoryPercent ?? 0,
      diskFreeBytes: diskFreeBytes(spec.cwd ?? process.cwd()),
      limits: this.limits,
    });
    if (guard !== null) {
      this.log.warn('护栏拒绝接单', { jobId: spec.jobId, reason: guard });
      const rejected: JobRecord = {
        jobId: spec.jobId,
        nodeId: this.nodeId,
        command: spec.command,
        pid: -1,
        status: 'failed',
        startedAt: Date.now(),
        endedAt: Date.now(),
        exitCode: null,
        outputHash: null,
        outputTail: guard,
        interruptible: spec.interruptible ?? false,
        checkpointNote: null,
        estimate: spec.estimate ?? null,
        gpuPercent: spec.gpuPercent ?? null,
      };
      this.jobs.set(spec.jobId, rejected);
      return rejected;
    }

    const chunks: string[] = [];
    let size = 0;
    const append = (text: string): void => {
      if (size >= MAX_OUTPUT_CHARS) return;
      chunks.push(text);
      size += text.length;
    };

    const handle = spawnProcess({
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
      onStdout: append,
      onStderr: append,
    });
    this.handles.set(spec.jobId, handle);

    const record: JobRecord = {
      jobId: spec.jobId,
      nodeId: this.nodeId,
      command: [spec.command, ...(spec.args ?? [])].join(' '),
      pid: handle.pid,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      outputHash: null,
      outputTail: '',
      interruptible: spec.interruptible ?? false,
      checkpointNote: null,
      estimate: spec.estimate ?? null,
      gpuPercent: spec.gpuPercent ?? null,
      estimate: spec.estimate ?? null,
      gpuPercent: spec.gpuPercent ?? null,
    };
    this.jobs.set(spec.jobId, record);
    this.startHeartbeat();

    const finish = (code: number | null, status: JobStatus): void => {
      const text = chunks.join('').slice(-4000);
      record.endedAt = Date.now();
      record.exitCode = code;
      record.status = status;
      record.outputHash = createHash('sha256').update(chunks.join('')).digest('hex');
      record.outputTail = text;
      this.handles.delete(spec.jobId);
      this.log.info('任务结束', { jobId: spec.jobId, exitCode: code, status });
      if (this.handles.size === 0) this.stopHeartbeat();
    };

    void handle.done.then(({ code }) => {
      finish(code, code === 0 ? 'done' : 'failed');
    });

    if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
      const timer = setTimeout(() => {
        if (record.status === 'running') {
          this.log.warn('任务超时，强杀', { jobId: spec.jobId });
          killTree(handle.pid, true);
        }
      }, spec.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      void handle.done.then(() => clearTimeout(timer));
    }

    return record;
  }

  /**
   * 暂停（仅 macOS 支持 SIGSTOP）。
   * Windows 只能靠任务自身 checkpoint：这里记一条明确说明，不假装成功。
   */
  pause(jobId: string): { paused: boolean; note: string } {
    const record = this.jobs.get(jobId);
    const handle = this.handles.get(jobId);
    if (record === undefined || handle === undefined) {
      return { paused: false, note: '任务不存在或已结束' };
    }
    if (!canSuspendProcess()) {
      record.checkpointNote = 'Windows 无法挂起进程，请任务自身写 checkpoint 后重跑';
      return { paused: false, note: record.checkpointNote };
    }
    try {
      suspendProcess(handle.pid);
      record.status = 'paused';
      record.checkpointNote = '已挂起（SIGSTOP），可原地续跑';
      return { paused: true, note: record.checkpointNote };
    } catch (error) {
      if (error instanceof PlatformError) return { paused: false, note: error.message };
      throw error;
    }
  }

  /** 强杀：Owner 一句话即杀，不需审批。 */
  kill(jobId: string): boolean {
    const handle = this.handles.get(jobId);
    const record = this.jobs.get(jobId);
    if (handle === undefined) {
      if (record !== undefined && record.status === 'running') record.status = 'killed';
      return false;
    }
    killTree(handle.pid, true);
    if (record !== undefined) {
      record.status = 'killed';
      record.checkpointNote = record.interruptible
        ? '可中断任务：已终止，可从最近 checkpoint 续跑'
        : '不可中断任务：已被 Owner 强杀，产出可能不完整';
    }
    return true;
  }

  /** 优雅停止：先 SIGTERM/无强制的 taskkill，再等一小会儿。 */
  async stop(jobId: string, graceMs = 1500): Promise<boolean> {
    const handle = this.handles.get(jobId);
    if (handle === undefined) return false;
    killTree(handle.pid, false);
    await Promise.race([handle.done, sleep(graceMs)]);
    if (this.handles.has(jobId) && isProcessAlive(handle.pid)) {
      killTree(handle.pid, true);
      return true;
    }
    return true;
  }

  status(): { jobs: JobRecord[]; running: number } {
    const jobs = Array.from(this.jobs.values());
    return { jobs, running: jobs.filter((job) => job.status === 'running').length };
  }

  get(jobId: string): JobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  /** 停止全部任务（模块关闭时）。 */
  async shutdown(): Promise<void> {
    for (const jobId of [...this.handles.keys()]) {
      await this.stop(jobId, 500);
    }
    this.stopHeartbeat();
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => {
      for (const [jobId, handle] of this.handles) {
        if (!isProcessAlive(handle.pid)) {
          const record = this.jobs.get(jobId);
          if (record !== undefined && record.status === 'running') {
            record.status = 'failed';
            record.endedAt = Date.now();
            record.checkpointNote = '心跳检测到进程消失';
          }
          this.handles.delete(jobId);
        }
      }
      if (this.handles.size === 0) this.stopHeartbeat();
    }, 2_000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

export function createExecutor(options: { nodeId: string; limits: ComputeLimits; log?: Logger }): Executor {
  return new Executor({ ...options, log: options.log ?? createLogger('compute:executor') });
}
