/**
 * 网络地址枚举：给邀请包准备 bootstrap 地址。
 * 只读本机网卡，不做探测。
 */
import os from 'node:os';

export function localAddresses(): string[] {
  const out: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] ?? []) {
      if (!info) continue;
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      if (info.internal) continue;
      out.push(info.address);
    }
  }
  return Array.from(new Set(out));
}

export function isPrivateAddress(address: string): boolean {
  return (
    address.startsWith('10.') ||
    address.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  );
}

/** 生成本机可被队友访问的地址列表（含端口）。 */
export function lanUrls(port: number): string[] {
  return localAddresses().map((address) => `http://${address}:${port}`);
}

/** 邀请包至少 3 个 bootstrap 地址；不足时用回环补齐并去重。 */
export function bootstrapUrls(port: number, extra: string[] = []): string[] {
  const candidates = [...extra, `http://127.0.0.1:${port}`, ...lanUrls(port)];
  const unique: string[] = [];
  for (const url of candidates) {
    const normalized = normalizeUrl(url);
    if (!unique.includes(normalized)) unique.push(normalized);
    if (unique.length >= 3) break;
  }
  while (unique.length < 3) {
    unique.push(`http://127.0.0.1:${port + unique.length}`);
  }
  return unique;
}

export function normalizeUrl(url: string): string {
  return String(url).trim().replace(/\/+$/, '');
}

/** 只接受 http/https，避免邀请包里塞进奇怪协议。 */
export function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
