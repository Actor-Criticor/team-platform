/**
 * 集成测试脚手架：真起 Hub + 两个 teamd 节点，走真实 HTTP/SSE。
 * 测试之间互不共享磁盘：每个用例一个临时根目录。
 */
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeTree, sleep } from '../../packages/platform/file.ts';
import { createSilentHub } from '../../packages/hub/server.ts';
import type { Hub } from '../../packages/hub/server.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';

/** 仓库根目录：仓库文件夹由平台自动创建（工作区/「仓库<编码>」），从 .team/repo.json 解析。 */
export function repoDir(node: Node): string {
  try {
    const file = path.join(node.workspace, '.team', 'repo.json');
    const raw = JSON.parse(readTextFile(file)) as { subdir?: unknown };
    const subdir = typeof raw.subdir === 'string' ? raw.subdir : '';
    return subdir === '' ? node.workspace : path.join(node.workspace, subdir);
  } catch {
    return node.workspace;
  }
}

export type Node = { teamd: Teamd; url: string; dataDir: string; workspace: string };

export type Cluster = {
  root: string;
  hub: Hub;
  hubUrl: string;
  nodes: Node[];
  stop(): Promise<void>;
};

export async function createCluster(name: string): Promise<Cluster> {
  const root = makeTempDir(`team-it-${name}-`);
  mkdirp(root);
  const hub = createSilentHub({ port: 0, host: '127.0.0.1' });
  const info = await hub.start();
  const nodes: Node[] = [];
  const cluster: Cluster = {
    root,
    hub,
    hubUrl: info.url,
    nodes,
    async stop() {
      for (const node of nodes.splice(0)) {
        try {
          await node.teamd.stop();
        } catch {
          // 已停止的节点再停会抛错，清场可忽略
        }
      }
      await hub.stop();
      removeTree(root);
    },
  };
  return cluster;
}

export async function addNode(cluster: Cluster, label: string, options: { computeEnabled?: boolean } = {}): Promise<Node> {
  const dataDir = path.join(cluster.root, label);
  mkdirp(dataDir);
  const teamd = createTeamd({
    dataDir,
    port: 0,
    hubUrl: cluster.hubUrl,
    computeEnabled: options.computeEnabled ?? false,
    quiet: true,
    displayName: label,
  });
  const info = await teamd.start();
  await teamd.ready;
  const node: Node = { teamd, url: info.url, dataDir, workspace: teamd.config.workspaceDir };
  cluster.nodes.push(node);
  return node;
}

/** 轮询直到条件成立；超时抛错（错误信息里带上你在等什么）。 */
export async function waitFor(label: string, timeoutMs: number, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastError === null ? '' : `；最后一次错误：${String(lastError)}`}`);
}

export async function httpJson<T = Record<string, any>>(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const data = (text === '' ? {} : JSON.parse(text)) as T;
  return { status: response.status, data };
}
