import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, readJson, removeTree, writeJsonAtomic } from '../../packages/platform/file.ts';
import { loadConfig, samePort, saveConfig, configPath, DEFAULT_HUB } from '../../apps/teamd/config.ts';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) removeTree(dir);
});

function tempDir(): string {
  const dir = makeTempDir('teamd-config-');
  temps.push(dir);
  return dir;
}

test('默认 hubUrl 指向 Hub 端口 7301，而不是 teamd 自己的 7788', () => {
  const dir = tempDir();
  const config = loadConfig({ dataDir: dir });
  assert.equal(config.hubUrl, DEFAULT_HUB);
  assert.equal(config.hubUrl.endsWith(':7301'), true);
});

test('老配置把 hubUrl 写成本机端口时自动纠正并落盘', () => {
  const dir = tempDir();
  const file = configPath(dir);
  writeJsonAtomic(file, { dataDir: dir, port: 7788, hubUrl: 'http://127.0.0.1:7788' });
  const config = loadConfig({ dataDir: dir });
  assert.equal(config.hubUrl, 'http://127.0.0.1:7301');
  const stored = readJson<{ hubUrl?: string }>(file);
  assert.equal(stored.hubUrl, 'http://127.0.0.1:7301', '纠正结果必须写回磁盘，否则每次启动都要重算');
});

test('远端 Hub 不受影响：只有指向本机同端口才算错配', () => {
  assert.equal(samePort('http://127.0.0.1:7788', 7788), true);
  assert.equal(samePort('http://localhost:7788', 7788), true);
  assert.equal(samePort('http://127.0.0.1:7301', 7788), false);
  assert.equal(samePort('http://192.168.1.5:7788', 7788), false);
  assert.equal(samePort('https://example.com', 443), false, '非本机地址永远不算错配');
  assert.equal(samePort('http://127.0.0.1', 80), true, '省略端口按协议默认值算');
  assert.equal(samePort('不是地址', 7788), false);
});

test('显式配置的远端 Hub 原样保留', () => {
  const dir = tempDir();
  saveConfig({ ...loadConfig({ dataDir: dir }), hubUrl: 'http://10.0.0.9:7301' });
  const config = loadConfig({ dataDir: dir });
  assert.equal(config.hubUrl, 'http://10.0.0.9:7301');
});
