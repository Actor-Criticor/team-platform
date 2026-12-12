#!/usr/bin/env node
/**
 * Hub 进程入口。
 * 用法：node packages/hub/main.ts --port 7788 [--host 0.0.0.0]
 */
import { createHub } from './server.ts';
import type { TeamEvent } from '../protocol/types.ts';
import { configureLog, createLogger, currentLogFile } from '../core/log.ts';
import { appendLine, exists, homeDir, mkdirp, readTextFile } from '../platform/file.ts';
import path from 'node:path';

function argValue(flag: string, fallback: string): string {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1]!;
  return fallback;
}

const port = Number(argValue('--port', '7301'));
const host = argValue('--host', '0.0.0.0');
const dataDir = argValue('--data', path.join(homeDir(), '.team-platform'));
const logDir = path.join(dataDir, 'logs');

configureLog({ file: path.join(logDir, `hub-${new Date().toISOString().slice(0, 10)}.log`), level: 'info' });
const log = createLogger('hub:main');

const eventsFile = path.join(dataDir, 'hub-events.jsonl');
mkdirp(dataDir);

/** 事件持久化：一行一个事件；坏行跳过，不拖垮启动。 */
const persist = {
  load(): TeamEvent[] {
    if (!exists(eventsFile)) return [];
    const out: TeamEvent[] = [];
    for (const line of readTextFile(eventsFile).split('\n')) {
      const text = line.trim();
      if (text === '') continue;
      try {
        out.push(JSON.parse(text) as TeamEvent);
      } catch {
        // 半行（进程被杀时可能出现）直接跳过
      }
    }
    return out;
  },
  append(events: TeamEvent[]): void {
    for (const event of events) appendLine(eventsFile, JSON.stringify(event));
  },
};

const hub = createHub({ port, host, log, persist });
const info = await hub.start();
log.info('hub ready', { url: info.url, port: info.port });
process.stdout.write(`Hub 已启动：${info.url}\n日志：${currentLogFile() ?? '(未落盘)'}\n`);

const shutdown = async (): Promise<void> => {
  log.info('hub 收到退出信号');
  await hub.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
