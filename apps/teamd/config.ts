/**
 * 本机配置（设备级）。算力开关只在这里——不做项目级开关。
 * 配置文件：<dataDir>/config.json
 */
import path from 'node:path';
import { randomBytes, generateKeyPairSync, createHash } from 'node:crypto';
import { exists, homeDir, mkdirp, readJson, writeJsonAtomic } from '../../packages/platform/file.ts';
import { normalizeUrl } from '../../packages/platform/net.ts';
import type { TeamConfig } from '../../packages/protocol/types.ts';

export const DEFAULT_PORT = 7788;
export const DEFAULT_HUB = 'http://127.0.0.1:7301';

export type FileConfig = Partial<TeamConfig> & {
  /** 日志级别 */
  level?: 'debug' | 'info' | 'warn' | 'error';
  /** 算力：本机硬上限（人设定） */
  computeLimits?: { maxCpuPercent: number; maxMemoryPercent: number; defaultLeaseMinutes: number };
};

export function defaultConfig(): TeamConfig {
  const dataDir = path.join(homeDir(), '.team-platform');
  return {
    nodeId: newId('node', 8),
    projectId: '',
    memberId: newId('m', 8),
    displayName: defaultDisplayName(),
    port: DEFAULT_PORT,
    hubUrl: DEFAULT_HUB,
    dataDir,
    workspaceDir: path.join(dataDir, 'work'),
    computeEnabled: false,
  };
}

export function defaultDisplayName(): string {
  const user = process.env.USERNAME ?? process.env.USER ?? '成员';
  return `${user}`;
}

export function configPath(dataDir: string): string {
  return path.join(dataDir, 'config.json');
}

/** 读取配置；缺失字段用默认值补齐，并把补齐结果写回（首次运行即固定身份）。 */
export function loadConfig(options: { dataDir?: string; file?: string } = {}): TeamConfig {
  const dataDir = options.dataDir ?? path.join(homeDir(), '.team-platform');
  const file = options.file ?? configPath(dataDir);
  const defaults = defaultConfig();
  let stored: FileConfig = {};
  if (exists(file)) {
    try {
      stored = readJson<FileConfig>(file);
    } catch {
      stored = {};
    }
  }
  const merged: TeamConfig = {
    ...defaults,
    ...stored,
    dataDir: stored.dataDir ?? dataDir,
    workspaceDir: stored.workspaceDir ?? path.join(stored.dataDir ?? dataDir, 'work'),
    port: Number(stored.port ?? defaults.port),
    hubUrl: normalizeUrl(stored.hubUrl ?? defaults.hubUrl),
    computeEnabled: Boolean(stored.computeEnabled ?? false),
  };
  // 老配置里 hubUrl 可能被写成本机 teamd 端口（历史默认值就是 7788），
  // 那会把同步打到自己的 /relay/* 上，永远 404。这里纠正并落盘一次。
  if (samePort(merged.hubUrl, merged.port)) {
    merged.hubUrl = defaults.hubUrl;
    saveConfig(merged, file);
  }
  if (!exists(file)) saveConfig(merged, file);
  return merged;
}

/** hubUrl 是否指向本机某个端口（用于识别「把自己当 Hub」的错配）。 */
export function samePort(url: string, port: number): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return false;
    const actual = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
    return actual === Number(port);
  } catch {
    return false;
  }
}

export function loadFileConfig(file: string): FileConfig {
  if (!exists(file)) return {};
  try {
    return readJson<FileConfig>(file);
  } catch {
    return {};
  }
}

export function saveConfig(config: TeamConfig, file?: string): void {
  const target = file ?? configPath(config.dataDir);
  mkdirp(path.dirname(target));
  writeJsonAtomic(target, config);
}

export function ensureDirs(config: TeamConfig): void {
  mkdirp(config.dataDir);
  mkdirp(config.workspaceDir);
  mkdirp(teamDir(config));
  mkdirp(path.join(config.dataDir, 'logs'));
}

/** 项目数据目录：CAS 与数据库都落在工作区的 .team 下（《架构.md》6.4）。 */
export function teamDir(config: TeamConfig): string {
  return path.join(config.workspaceDir, '.team');
}

export function dbPath(config: TeamConfig): string {
  return path.join(teamDir(config), 'team.db');
}

export function logPath(config: TeamConfig, name = 'teamd'): string {
  const day = new Date().toISOString().slice(0, 10);
  return path.join(config.dataDir, 'logs', `${name}-${day}.log`);
}

/**
 * 生成设备密钥对（Ed25519）。私钥只在本机，绝不外发。
 * 返回 base64 便于落库。
 */
export function generateIdentityKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  return { publicKey: pub, privateKey: priv };
}

/** 短 id：node_x / m_x / p_x / a_x。 */
export function newId(prefix: string, bytes = 6): string {
  const hex = randomBytes(bytes).toString('hex');
  return `${prefix}_${hex}`;
}

/** 本机 Agent 标识：节点级稳定值（同一台机器只有一个执行体）。 */
export function agentIdOf(nodeId: string, memberId: string): string {
  return `a_${createHash('sha256').update(`${nodeId}:${memberId}`).digest('hex').slice(0, 8)}`;
}

/** 命令行覆盖：--port/--hub/--data/--workspace/--compute/--name。 */
export function applyCliOverrides(config: TeamConfig, argv: string[]): TeamConfig {
  const out = { ...config };
  const read = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const port = read('--port');
  if (port !== undefined && Number.isFinite(Number(port))) out.port = Number(port);
  const hub = read('--hub');
  if (hub !== undefined) out.hubUrl = normalizeUrl(hub);
  const data = read('--data');
  if (data !== undefined) {
    out.dataDir = path.resolve(data);
    out.workspaceDir = path.join(out.dataDir, 'work');
  }
  const workspace = read('--workspace');
  if (workspace !== undefined) out.workspaceDir = path.resolve(workspace);
  const name = read('--name');
  if (name !== undefined) out.displayName = name;
  if (argv.includes('--compute')) out.computeEnabled = true;
  if (argv.includes('--no-compute')) out.computeEnabled = false;
  return out;
}

/** 设备级算力开关（唯一开关点）。 */
export function setComputeEnabled(config: TeamConfig, enabled: boolean, file?: string): TeamConfig {
  const next = { ...config, computeEnabled: enabled };
  saveConfig(next, file);
  return next;
}
