/**
 * 入参校验单测：这是「收紧接口」的第一道闸。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ValidationError,
  requireEnum,
  requireInt,
  requireKnownKeys,
  requireRepoPath,
  requireRepoPaths,
  requireString,
  requireStringArray,
} from '../../apps/teamd/validate.ts';

test('requireString：必填/选填/长度/类型', () => {
  assert.equal(requireString(' 你好 ', 'x'), '你好');
  assert.equal(requireString(undefined, 'x', { optional: true }), '');
  assert.throws(() => requireString('', 'x'), ValidationError);
  assert.throws(() => requireString('   ', 'x'), ValidationError);
  assert.throws(() => requireString(42, 'x'), ValidationError);
  assert.throws(() => requireString('a'.repeat(11), 'x', { max: 10 }), ValidationError);
});

test('requireEnum：只接受枚举值', () => {
  assert.equal(requireEnum('merged', ['merged', 'rejected'], 'action'), 'merged');
  assert.throws(() => requireEnum('hack', ['merged'], 'action'), ValidationError);
  assert.throws(() => requireEnum(1, ['merged'], 'action'), ValidationError);
});

test('requireInt：范围与取整', () => {
  assert.equal(requireInt('4', 'cpu'), 4);
  assert.equal(requireInt(4.6, 'cpu'), 5);
  assert.throws(() => requireInt(0, 'cpu', { min: 1 }), ValidationError);
  assert.throws(() => requireInt(999, 'cpu', { max: 256 }), ValidationError);
  assert.throws(() => requireInt('abc', 'cpu'), ValidationError);
  assert.equal(requireInt(undefined, 'cpu', { optional: true, fallback: 200 }), 200);
});

test('requireRepoPath：拒绝绝对路径、.. 和内部目录', () => {
  assert.equal(requireRepoPath('src/a.py'), 'src/a.py');
  assert.equal(requireRepoPath('src\\a.py'), 'src/a.py');
  assert.equal(requireRepoPath('./docs/x.md'), 'docs/x.md');
  assert.throws(() => requireRepoPath('/etc/passwd'), ValidationError);
  assert.throws(() => requireRepoPath('C:\\Windows\\a'), ValidationError);
  assert.throws(() => requireRepoPath('a/../../b'), ValidationError);
  assert.throws(() => requireRepoPath('.team/team.db'), ValidationError);
  assert.throws(() => requireRepoPath('node_modules/x'), ValidationError);
  assert.deepEqual(requireRepoPaths(['a.py', 'b/c.md', 'a.py']), ['a.py', 'b/c.md']);
});

test('requireStringArray / requireKnownKeys：防乱塞字段', () => {
  assert.deepEqual(requireStringArray(['a', ' a ', 'b'], 'x'), ['a', 'b']);
  assert.throws(() => requireStringArray('a', 'x'), ValidationError);
  assert.throws(() => requireStringArray([1], 'x'), ValidationError);
  assert.deepEqual(requireKnownKeys({ a: 1 }, ['a', 'b'], 'params'), { a: 1 });
  assert.throws(() => requireKnownKeys({ a: 1, evil: 2 }, ['a'], 'params'), ValidationError);
});
