/**
 * 结构化日志：JSON 行，字段固定 ts/level/module/msg。
 * 全仓禁止用 console.log 当日志。
 */
import { appendLine } from '../platform/file.ts';
import type { Logger } from '../protocol/contracts.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogOptions = {
  file?: string | null;
  level?: LogLevel;
  /** 同时写 stderr（守护进程被前台拉起时看得到） */
  mirror?: boolean;
};

const state: { file: string | null; level: LogLevel; mirror: boolean; buffer: string[] } = {
  file: null,
  level: 'info',
  mirror: false,
  buffer: [],
};

export function configureLog(options: LogOptions): void {
  if (options.file !== undefined) state.file = options.file;
  if (options.level !== undefined) state.level = options.level;
  if (options.mirror !== undefined) state.mirror = options.mirror;
}

export function currentLogFile(): string | null {
  return state.file;
}

/** 生成一条日志串（测试用，不落盘）。 */
export function formatLogRecord(
  level: LogLevel,
  module: string,
  msg: string,
  fields: Record<string, unknown> = {},
): string {
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    module,
    msg,
  };
  for (const key of Object.keys(fields)) {
    if (record[key] === undefined) record[key] = fields[key];
  }
  return JSON.stringify(record);
}

/** 取最近写入的日志行（受 logRing 限制），用于诊断与测试。 */
export function recentLogs(limit = 50): string[] {
  return state.buffer.slice(-limit);
}

function write(level: LogLevel, module: string, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[state.level]) return;
  const line = formatLogRecord(level, module, msg, fields);
  state.buffer.push(line);
  if (state.buffer.length > 500) state.buffer.splice(0, state.buffer.length - 500);
  if (state.file !== null) {
    try {
      appendLine(state.file, line);
    } catch {
      // 日志写失败不能拖垮业务：只丢这一行
    }
  }
  if (state.mirror || ORDER[level] >= ORDER.warn) {
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      // stderr 不可写时静默（例如被父进程关闭）
    }
  }
}

export function createLogger(module: string): Logger {
  const scoped = (suffix: string): string => (suffix === '' ? module : `${module}:${suffix}`);
  return {
    debug(msg, fields) {
      write('debug', module, msg, fields);
    },
    info(msg, fields) {
      write('info', module, msg, fields);
    },
    warn(msg, fields) {
      write('warn', module, msg, fields);
    },
    error(msg, fields) {
      write('error', module, msg, fields);
    },
    child(suffix: string) {
      return createLogger(scoped(suffix));
    },
  };
}

/** 静默 logger：测试里避免噪音。 */
export function silentLogger(): Logger {
  const noop = (): void => {};
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child() {
      return silentLogger();
    },
  };
}
