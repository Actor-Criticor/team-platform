import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson,
  clip,
  detectEol,
  fromUtf8,
  isBinary,
  lineBody,
  sha256Hex,
  splitLinesKeepEol,
  toNFC,
  toNFD,
  utf8,
} from '../../packages/platform/encoding.ts';

test('NFC/NFD 归一', () => {
  assert.equal(toNFC('e\u0301'), 'é');
  assert.equal(toNFD('é'), 'e\u0301');
  assert.equal(toNFC('名字'), '名字');
});

test('UTF-8 往返', () => {
  const text = '论文 · 结果 0.37';
  assert.equal(fromUtf8(utf8(text)), text);
});

test('二进制识别：含 NUL 即二进制', () => {
  assert.equal(isBinary(Buffer.from('hello')), false);
  assert.equal(isBinary(Buffer.from([0x61, 0x00, 0x62])), true);
});

test('行尾识别不修改内容', () => {
  assert.equal(detectEol('a\r\nb\r\n'), 'crlf');
  assert.equal(detectEol('a\nb\n'), 'lf');
  assert.equal(detectEol('a\r\nb\n'), 'mixed');
  assert.equal(detectEol('abc'), 'none');
});

test('保留行尾切分', () => {
  assert.deepEqual(splitLinesKeepEol('a\nb'), ['a\n', 'b']);
  assert.deepEqual(splitLinesKeepEol('a\r\nb\r\n'), ['a\r\n', 'b\r\n']);
  assert.equal(lineBody('a\r\n'), 'a');
  assert.equal(lineBody('a\n'), 'a');
});

test('空内容 sha256 已知值', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('稳定 JSON：键排序', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  assert.equal(canonicalJson({ a: 1 }), canonicalJson({ a: 1 }));
});

test('截断保留长度上限', () => {
  assert.equal(clip('abcdef', 4), 'abc…');
  assert.equal(clip('abc', 4), 'abc');
});
