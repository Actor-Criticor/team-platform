/**
 * 文件预览 / 最小 ZIP 读取的单测。
 * 这里自己构造 ZIP（stored 不压缩），验证 docx/pptx/xlsx 的正文抽取。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { readZipEntries } from '../../packages/platform/zip.ts';
import { classify, extractOfficeText, extnameOf, previewFile } from '../../apps/teamd/preview.ts';

/** 构造一个不压缩（method=0）的 ZIP。 */
function makeZip(files: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.data, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // method = 0（stored）
    local.writeUInt32LE(0, 14); // crc 不校验时可为 0
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10); // method
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('extnameOf / classify：代码、图片、PDF、Office、二进制', () => {
  assert.equal(extnameOf('a/b/c.PY'), 'py');
  assert.equal(extnameOf('Dockerfile'), 'dockerfile');
  assert.equal(classify('src/main.py').kind, 'text');
  assert.equal(classify('论文.docx').kind, 'office');
  assert.equal(classify('汇报.pptx').kind, 'office');
  assert.equal(classify('附件.pdf').kind, 'pdf');
  assert.equal(classify('图.png').kind, 'image');
  assert.equal(classify('模型.pt').kind, 'binary');
});

test('readZipEntries：能读出 ZIP 里的文件内容', () => {
  const zip = makeZip([{ name: 'a.txt', data: 'hello' }]);
  const entries = readZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.name, 'a.txt');
  assert.equal(entries[0]!.data.toString('utf8'), 'hello');
});

test('docx：抽出段落文字', () => {
  const documentXml = `<?xml version="1.0"?><w:document><w:body>
    <w:p><w:r><w:t>第一段</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段</w:t><w:t xml:space="preserve"> 续写</w:t></w:r></w:p>
  </w:body></w:document>`;
  const zip = makeZip([{ name: 'word/document.xml', data: documentXml }]);
  const text = extractOfficeText(zip, '报告.docx');
  assert.match(text, /第一段/);
  assert.match(text, /第二段 续写/);
});

test('pptx：按页抽文字', () => {
  const slide1 = '<p:sld><a:t>封面</a:t></p:sld>';
  const slide2 = '<p:sld><a:t>结论</a:t><a:t>RMSE 0.0184</a:t></p:sld>';
  const zip = makeZip([
    { name: 'ppt/slides/slide1.xml', data: slide1 },
    { name: 'ppt/slides/slide2.xml', data: slide2 },
  ]);
  const text = extractOfficeText(zip, '汇报.pptx');
  assert.match(text, /第 1 页/);
  assert.match(text, /封面/);
  assert.match(text, /第 2 页/);
  assert.match(text, /RMSE 0\.0184/);
});

test('previewFile：文本/图片/PDF/Office 分流正确', () => {
  const text = previewFile(Buffer.from('print(1)\n', 'utf8'), 'a.py');
  assert.equal(text.kind, 'text');
  assert.equal(text.text, 'print(1)\n');

  const image = previewFile(Buffer.from([0x89, 0x50]), 'x.png');
  assert.equal(image.kind, 'image');
  assert.equal(image.raw, true);

  const pdf = previewFile(Buffer.from('%PDF-1.4'), 'a.pdf');
  assert.equal(pdf.kind, 'pdf');

  const docxXml = '<w:document><w:p><w:r><w:t>你好</w:t></w:r></w:p></w:document>';
  const office = previewFile(makeZip([{ name: 'word/document.xml', data: docxXml }]), 'a.docx');
  assert.equal(office.kind, 'office');
  assert.match(office.text ?? '', /你好/);

  const binary = previewFile(Buffer.from([0, 1, 2, 3]), 'weights.bin');
  assert.equal(binary.kind, 'binary');
});
