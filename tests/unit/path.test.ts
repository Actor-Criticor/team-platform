import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  baseName,
  extName,
  isAncestorDir,
  isReservedName,
  isUnderPath,
  joinRel,
  matchLongestPrefix,
  normalizeRelPath,
  parentDir,
  pathKey,
  resolveInside,
  toPosix,
  validateRelPath,
} from '../../packages/platform/path.ts';

test('反斜杠统一成正斜杠', () => {
  assert.equal(toPosix('a\\b\\c.txt'), 'a/b/c.txt');
  assert.equal(normalizeRelPath('.\\code\\a.py'), 'code/a.py');
});

test('规范化去掉冗余段并做 NFC 归一', () => {
  assert.equal(normalizeRelPath('./a//b/./c/'), 'a/b/c');
  assert.equal(normalizeRelPath('e\u0301.txt'), 'é.txt');
});

test('pathKey 大小写不敏感', () => {
  assert.equal(pathKey('Code/A.PY'), 'code/a.py');
  assert.equal(pathKey('code/a.py'), pathKey('CODE/A.py'));
});

test('校验拒绝绝对路径与上级逃逸', () => {
  assert.equal(validateRelPath('C:/windows/system32').ok, false);
  assert.equal(validateRelPath('/etc/passwd').ok, false);
  assert.equal(validateRelPath('../secret.txt').ok, false);
  assert.equal(validateRelPath('a/../../b').ok, false);
});

test('校验拒绝非法字符、保留名、结尾点与超长路径', () => {
  assert.equal(validateRelPath('a<b.txt').ok, false);
  assert.equal(validateRelPath('a?b.txt').ok, false);
  assert.equal(validateRelPath('CON.txt').ok, false);
  assert.equal(validateRelPath('dir/NUL').ok, false);
  assert.equal(validateRelPath('a./b.txt').ok, false);
  assert.equal(validateRelPath('a'.repeat(300)).ok, false);
});

test('中文与空格文件名可以通过', () => {
  const check = validateRelPath('论文/第一章 引言.docx');
  assert.equal(check.ok, true);
  if (check.ok) assert.equal(check.path, '论文/第一章 引言.docx');
});

test('resolveInside 阻止越界', () => {
  const root = process.cwd();
  const inside = resolveInside(root, 'code/a.py');
  assert.ok(inside.startsWith(root));
  assert.throws(() => resolveInside(root, '../escape.txt'), /路径/);
});

test('isUnderPath 与祖先判定', () => {
  assert.equal(isUnderPath('C:/work', 'C:/work/a/b.txt'), true);
  assert.equal(isUnderPath('C:/work', 'C:/work2/a.txt'), false);
  assert.equal(isAncestorDir('code', 'code/a.py'), true);
  assert.equal(isAncestorDir('code/', 'CODE/A.py'), true);
  assert.equal(isAncestorDir('code', 'papers/a.py'), false);
});

test('目录/文件名工具', () => {
  assert.equal(parentDir('code/sub/a.py'), 'code/sub');
  assert.equal(parentDir('a.py'), '');
  assert.equal(baseName('code/sub/a.py'), 'a.py');
  assert.equal(extName('a.tar.gz'), '.gz');
  assert.equal(extName('Makefile'), '');
  assert.equal(joinRel('code', '', 'a.py'), 'code/a.py');
  assert.equal(isReservedName('com7.txt'), true);
});

test('最具体负责人目录优先', () => {
  const dirs = ['', 'code', 'code/experiments'];
  assert.equal(matchLongestPrefix(dirs, 'code/experiments/run.py'), 'code/experiments');
  assert.equal(matchLongestPrefix(dirs, 'code/a.py'), 'code');
  assert.equal(matchLongestPrefix(dirs, 'papers/main.tex'), '');
  assert.equal(matchLongestPrefix(['code'], 'papers/main.tex'), null);
});
