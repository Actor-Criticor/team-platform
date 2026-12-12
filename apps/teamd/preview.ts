/**
 * 文件预览：把各种格式变成浏览器能看的东西。
 *
 * 覆盖范围：
 *  - 代码 / 文本 / markdown / json / csv ... → 原文
 *  - 图片（png/jpg/gif/webp/svg）→ 原图（交给 <img>）
 *  - PDF → 原文件（交给浏览器 <iframe>）
 *  - Word(docx) / PowerPoint(pptx) / Excel(xlsx) → 解 ZIP 抽正文文本（预览用，不保真排版）
 *  - 其它二进制 → 只给类型和大小
 *
 * 纯函数，便于单测；不落盘。
 *
 * @module teamd/preview
 */
import { readZipEntries, type ZipEntry } from '../../packages/platform/zip.ts';

export type PreviewKind = 'text' | 'image' | 'pdf' | 'office' | 'binary';

export type PreviewResult = {
  kind: PreviewKind;
  /** 浏览器用的 MIME（原文件类型） */
  mime: string;
  /** text / office 时的可读文本 */
  text: string | null;
  /** 是否需要前端用原始文件地址（image/pdf） */
  raw: boolean;
  size: number;
  note: string | null;
};

const TEXT_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'log',
  'csv',
  'tsv',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'py',
  'ipynb',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'go',
  'rs',
  'rb',
  'php',
  'swift',
  'kt',
  'kts',
  'scala',
  'r',
  'm',
  'jl',
  'lua',
  'pl',
  'sh',
  'bash',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'tex',
  'bib',
  'vue',
  'svelte',
  'gradle',
  'properties',
  'dockerfile',
]);

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

const OFFICE_MIME: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** 从文件名取小写扩展名（无扩展名返回空串）。 */
export function extnameOf(filename: string): string {
  const base = filename.replaceAll('\\', '/').split('/').pop() ?? '';
  const index = base.lastIndexOf('.');
  if (index < 0 || index === base.length - 1) return base.toLowerCase() === 'dockerfile' ? 'dockerfile' : '';
  return base.slice(index + 1).toLowerCase();
}

/** 判断预览类型（不读内容，先按扩展名）。 */
export function classify(filename: string): { kind: PreviewKind; mime: string } {
  const ext = extnameOf(filename);
  if (ext !== '' && IMAGE_MIME[ext] !== undefined) return { kind: 'image', mime: IMAGE_MIME[ext]! };
  if (ext === 'pdf') return { kind: 'pdf', mime: 'application/pdf' };
  if (OFFICE_MIME[ext] !== undefined) return { kind: 'office', mime: OFFICE_MIME[ext]! };
  if (TEXT_EXTS.has(ext)) return { kind: 'text', mime: 'text/plain; charset=utf-8' };
  if (ext === '') return { kind: 'text', mime: 'text/plain; charset=utf-8' };
  return { kind: 'binary', mime: 'application/octet-stream' };
}

/* ------------------------------ Office 文本抽取 ------------------------------ */

function decodeXmlText(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, code: string) => String.fromCodePoint(parseInt(code, 16)));
}

function extractTagTexts(xml: string, tag: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  for (const match of xml.matchAll(pattern)) out.push(decodeXmlText(match[1] ?? ''));
  return out;
}

function entryText(entries: ZipEntry[], name: string): string | null {
  const entry = entries.find((item) => item.name === name);
  return entry === undefined ? null : entry.data.toString('utf8');
}

function sortedSlides(entries: ZipEntry[]): ZipEntry[] {
  return entries
    .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry.name))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/.exec(a.name)?.[1] ?? '0');
      const nb = Number(/slide(\d+)\.xml$/.exec(b.name)?.[1] ?? '0');
      return na - nb;
    });
}

/**
 * 从 Office 文件里抽正文文本。
 * @param filename 文件名（用于判断 docx/pptx/xlsx）
 */
export function extractOfficeText(buffer: Buffer, filename: string): string {
  const ext = extnameOf(filename);
  const entries = readZipEntries(buffer);
  if (ext === 'docx') {
    const xml = entryText(entries, 'word/document.xml');
    if (xml === null) throw new Error('docx 缺少 word/document.xml');
    const paragraphs = xml.split('</w:p>').map((part) => extractTagTexts(part, 'w:t').join(''));
    return paragraphs.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (ext === 'pptx') {
    const slides = sortedSlides(entries);
    if (slides.length === 0) throw new Error('pptx 里没有幻灯片');
    return slides
      .map((slide, index) => {
        const text = extractTagTexts(slide.data.toString('utf8'), 'a:t').join('\n');
        return `—— 第 ${index + 1} 页 ——\n${text}`;
      })
      .join('\n\n')
      .trim();
  }
  if (ext === 'xlsx') {
    const shared = entryText(entries, 'xl/sharedStrings.xml');
    if (shared !== null) {
      const texts = extractTagTexts(shared, 't');
      return texts.join('\n').trim();
    }
    const sheets = entries.filter((entry) => /^xl\/worksheets\/sheet\d+\.xml$/.test(entry.name));
    if (sheets.length === 0) throw new Error('xlsx 里没有工作表');
    return sheets
      .map((sheet) => extractTagTexts(sheet.data.toString('utf8'), 'v').join('\t'))
      .join('\n')
      .trim();
  }
  return '';
}

/* ------------------------------ 统一入口 ------------------------------ */

/** 预览一个文件：文本给文本、Office 抽文字、图片/PDF 标记 raw。 */
export function previewFile(buffer: Buffer, filename: string): PreviewResult {
  const { kind, mime } = classify(filename);
  if (kind === 'office') {
    try {
      const text = extractOfficeText(buffer, filename);
      return { kind: 'office', mime, text, raw: false, size: buffer.length, note: '仅提取文字预览，排版请在本地打开原文件' };
    } catch (error) {
      return {
        kind: 'binary',
        mime,
        text: null,
        raw: false,
        size: buffer.length,
        note: `无法解析该 Office 文件：${(error as Error).message}`,
      };
    }
  }
  if (kind === 'text') {
    const text = buffer.toString('utf8');
    // 含 NUL 的当二进制处理
    if (text.includes('\u0000')) {
      return { kind: 'binary', mime: 'application/octet-stream', text: null, raw: false, size: buffer.length, note: null };
    }
    return { kind: 'text', mime, text, raw: false, size: buffer.length, note: null };
  }
  if (kind === 'image' || kind === 'pdf') {
    return { kind, mime, text: null, raw: true, size: buffer.length, note: null };
  }
  return { kind: 'binary', mime, text: null, raw: false, size: buffer.length, note: '二进制文件，无法预览' };
}
