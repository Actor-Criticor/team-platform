/**
 * Hub 地址选择：多机协作时，每台机器都要连**同一个** Hub。
 *
 * 之前的 bug：邀请包里写的是 `127.0.0.1:7301`，加入方会连到自己的本机 Hub，
 * 于是两台机器各连各的、永远看不到对方。
 *
 * 现在的规则：
 *  - 候选地址来自 项目记录 + 本机默认
 *  - 优先探测**非回环**地址（队友机器的局域网地址），连得上就用
 *  - 都连不上才退回本机回环（单机演示场景）
 *
 * @module teamd/hub-select
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 解析 URL 主机名；解析失败返回空串。 */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** 是否回环地址（指向本机）。 */
export function isLoopbackUrl(url: string): boolean {
  const host = hostOf(url).toLowerCase();
  return host !== '' && LOOPBACK_HOSTS.has(host);
}

/** 从 Hub 地址里取端口（邀请包里的 bootstrap 地址要用 Hub 端口，不是 teamd 端口）。 */
export function hubPortOf(hubUrl: string, fallback = 7301): number {
  try {
    const port = Number(new URL(hubUrl).port);
    return Number.isFinite(port) && port > 0 ? port : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 候选地址排序：去重、规范化。
 * `preferRemote` 为 true 时（加入方），局域网地址排在回环前面；
 * 创建方自己优先本机回环，避免绕局域网走一圈。
 */
export function orderHubCandidates(urls: string[], preferRemote: boolean): string[] {
  const seen = new Set<string>();
  const remote: string[] = [];
  const local: string[] = [];
  for (const raw of urls) {
    const url = String(raw ?? '').trim().replace(/\/+$/, '');
    if (url === '' || seen.has(url)) continue;
    seen.add(url);
    if (isLoopbackUrl(url)) local.push(url);
    else remote.push(url);
  }
  return preferRemote ? [...remote, ...local] : [...local, ...remote];
}

/** 探测一个 Hub 是否可达（默认 GET /health，600ms 超时）。 */
export async function probeHub(url: string, timeoutMs = 600): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 从候选里挑一个能连上的 Hub。
 * 非回环地址并行探测；都失败则退回第一个候选（通常是本机回环）。
 */
export async function pickHubCandidate(
  urls: string[],
  options: { probe?: (url: string) => Promise<boolean> } = {},
): Promise<{ url: string; reachable: boolean }> {
  const probe = options.probe ?? ((url: string) => probeHub(url));
  const candidates = urls.filter((url) => url !== '');
  if (candidates.length === 0) return { url: '', reachable: false };
  const remote = candidates.filter((url) => !isLoopbackUrl(url));
  if (remote.length > 0) {
    const results = await Promise.all(remote.map(async (url) => ({ url, ok: await probe(url) })));
    const hit = results.find((item) => item.ok);
    if (hit !== undefined) return { url: hit.url, reachable: true };
  }
  // 都连不上时回退本机回环（局域网地址不可达时不能把同步打到黑洞里）
  const fallback = candidates.find((url) => isLoopbackUrl(url)) ?? candidates[0]!;
  return { url: fallback, reachable: false };
}
