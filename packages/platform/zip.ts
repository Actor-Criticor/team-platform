/**
 * 最小 ZIP 读取器（零依赖）。
 *
 * 用途：docx / pptx / xlsx 本质是 ZIP 包，要抽里面的 XML 文本做预览。
 * 只实现「读」：解析中央目录 → 取每个 entry 的压缩数据 → method 8 用 zlib inflateRaw 解压。
 *
 * 不追求完整规范（不处理 ZIP64 / 加密 / 分卷），够读 Office 文件即可。
 *
 * @module platform/zip
 */
import { inflateRawSync } from 'node:zlib';

export type ZipEntry = { name: string; data: Buffer };

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function findEndOfCentralDirectory(buffer: Buffer): number {
  // EOCD 至少 22 字节，扫描最后 64KB（注释可能更长，这里够用）
  const start = Math.max(0, buffer.length - 0x10000);
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIG) return offset;
  }
  return -1;
}

/**
 * 读取 ZIP 里的所有文件。
 * @param buffer zip 文件字节
 * @param options.maxEntries 最多读多少个 entry（防炸）
 * @param options.maxEntryBytes 单个 entry 解压后最多多少字节
 */
export function readZipEntries(
  buffer: Buffer,
  options: { maxEntries?: number; maxEntryBytes?: number } = {},
): ZipEntry[] {
  const maxEntries = options.maxEntries ?? 2000;
  const maxEntryBytes = options.maxEntryBytes ?? 8 * 1024 * 1024;
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（找不到中央目录）');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (cdOffset >= buffer.length) throw new Error('ZIP 中央目录偏移非法');

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let index = 0; index < Math.min(count, maxEntries); index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CD_SIG) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue; // 目录 entry
    if (uncompressedSize > maxEntryBytes) continue;

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIG) continue;
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) continue;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    try {
      const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
      if (data.length > maxEntryBytes) continue;
      entries.push({ name, data });
    } catch {
      // 单个 entry 解压失败跳过，不影响其它文件
    }
  }
  return entries;
}

/** 按名字找 entry（大小写不敏感的前缀/精确匹配由调用方决定）。 */
export function findZipEntry(entries: ZipEntry[], name: string): ZipEntry | null {
  return entries.find((entry) => entry.name === name) ?? null;
}
