/**
 * 文件监听必须忽略 `.team/` 的回归测试。
 *
 * 事故形态：`WorkstateTracker.refresh()` 每轮都会往 `<工作区>/.team/team.db` 写记录，
 * 而 `watchTree` 递归监听整个工作区且不过滤 `.team/`。于是
 * 「扫描 → 写库 → 触发监听 → 再扫描」变成自激循环：单核 100%、HTTP 超时、连接堆积。
 *
 * 这里的断言就是在锁死"自己写自己的数据目录不会触发自己"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_IGNORE, watchTree } from '../../packages/platform/file.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeRoot(prefix = 'tp-watch-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('写 .team/ 内部文件不会触发监听回调', async () => {
  const root = makeRoot();
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });

  const changes: string[][] = [];
  const handle = watchTree(root, (changed) => changes.push(changed), {
    debounceMs: 80,
    ignore: [...DEFAULT_IGNORE],
  });
  try {
    fs.writeFileSync(path.join(teamDir, 'team.db'), 'x');
    fs.writeFileSync(path.join(teamDir, 'team.db-wal'), 'y');
    fs.writeFileSync(path.join(teamDir, 'objects.tmp'), 'z');
    await sleep(400);
    assert.deepEqual(changes, [], `写 .team/ 不应触发刷新，实际触发：${JSON.stringify(changes)}`);
  } finally {
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('工作区里的普通文件仍然会触发监听', async () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });

  const changes: string[][] = [];
  const handle = watchTree(root, (changed) => changes.push(changed), {
    debounceMs: 80,
    ignore: [...DEFAULT_IGNORE],
  });
  try {
    await sleep(60);
    fs.writeFileSync(path.join(root, 'src', 'main.py'), 'print(1)');
    await sleep(500);
    assert.ok(changes.length >= 1, '普通文件写入必须触发');
    const flat = changes.flat().join('|').replaceAll('\\', '/');
    assert.match(flat, /main\.py/, `变更列表里应包含 main.py，实际：${flat}`);
  } finally {
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('回调里写 .team/ 不会形成自激循环（事故的精确复现）', async () => {
  const root = makeRoot();
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });

  let calls = 0;
  const handle = watchTree(
    root,
    () => {
      calls += 1;
      // 模拟 refresh()：一轮扫描后把结果写进数据库
      fs.writeFileSync(path.join(teamDir, 'team.db'), `row-${calls}`);
    },
    { debounceMs: 80, ignore: [...DEFAULT_IGNORE] },
  );
  try {
    await sleep(60);
    fs.writeFileSync(path.join(root, 'work.txt'), 'hello');
    await sleep(900);
    // 一次外部改动 → 回调一次；写库不应再触发第二轮
    assert.equal(calls, 1, `应只触发 1 次，实际 ${calls} 次（>1 说明自激循环仍在）`);
  } finally {
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('默认 ignore 已包含 .team / .git / node_modules', () => {
  assert.ok(DEFAULT_IGNORE.includes('.team'));
  assert.ok(DEFAULT_IGNORE.includes('.git'));
  assert.ok(DEFAULT_IGNORE.includes('node_modules'));
});

test('嵌套子目录里的 .team 不会形成自激循环（Windows 可能只报父目录名）', async () => {
  const root = makeRoot();
  const nestedTeam = path.join(root, 'sub', '.team');
  fs.mkdirSync(nestedTeam, { recursive: true });

  const changes: string[][] = [];
  let refreshCalls = 0;
  const handle = watchTree(
    root,
    (changed) => {
      refreshCalls += 1;
      changes.push(changed);
    },
    { debounceMs: 80, ignore: [...DEFAULT_IGNORE] },
  );
  try {
    fs.writeFileSync(path.join(nestedTeam, 'team.db'), 'x');
    await sleep(600);
    // Windows 的递归 fs.watch 对深层文件可能只报父目录名（这里是 `sub`），
    // 于是拿不到 `.team` 这一段 —— 放宽为"最多触发一次"，关键是不能循环。
    assert.ok(refreshCalls <= 1, `应最多刷新 1 次，实际 ${refreshCalls} 次`);
  } finally {
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
