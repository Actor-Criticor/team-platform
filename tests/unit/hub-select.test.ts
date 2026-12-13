import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hubPortOf,
  isLoopbackUrl,
  orderHubCandidates,
  pickHubCandidate,
} from '../../apps/teamd/hub-select.ts';

test('isLoopbackUrl 识别本机地址', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:7301'), true);
  assert.equal(isLoopbackUrl('http://localhost:7301'), true);
  assert.equal(isLoopbackUrl('http://192.168.1.5:7301'), false);
  assert.equal(isLoopbackUrl('http://10.0.0.2:7301'), false);
});

test('hubPortOf 从 hub 地址取端口（默认 7301）', () => {
  assert.equal(hubPortOf('http://127.0.0.1:7301'), 7301);
  assert.equal(hubPortOf('http://192.168.1.5:9999'), 9999);
  assert.equal(hubPortOf('not-a-url'), 7301);
});

test('orderHubCandidates：加入方优先局域网，创建方优先本机', () => {
  const urls = ['http://127.0.0.1:7301', 'http://192.168.1.5:7301', 'http://127.0.0.1:7301/'];
  assert.deepEqual(orderHubCandidates(urls, true), [
    'http://192.168.1.5:7301',
    'http://127.0.0.1:7301',
  ]);
  assert.deepEqual(orderHubCandidates(urls, false), [
    'http://127.0.0.1:7301',
    'http://192.168.1.5:7301',
  ]);
});

test('pickHubCandidate：优先可连通的局域网 Hub，都失败才回退本机', async () => {
  const calls = [];
  const probe = async (url) => {
    calls.push(url);
    return url.includes('192.168.1.5');
  };
  const picked = await pickHubCandidate(
    ['http://127.0.0.1:7301', 'http://192.168.1.5:7301'],
    { probe },
  );
  assert.equal(picked.url, 'http://192.168.1.5:7301');
  assert.equal(picked.reachable, true);

  const fallback = await pickHubCandidate(
    ['http://127.0.0.1:7301', 'http://192.168.1.5:7301'],
    { probe: async () => false },
  );
  assert.equal(fallback.url, 'http://127.0.0.1:7301');
  assert.equal(fallback.reachable, false);
});
