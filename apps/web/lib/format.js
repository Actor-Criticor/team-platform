/**
 * 纯格式化工具（无 DOM、无网络、无状态依赖）。
 * 抽出来的目的：渲染代码与业务逻辑分开，单测可以直接 import。
 */

/** HTML 转义。 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** 路径太长时省略中间，**优先保留尾部**（文件名/后缀比目录名更重要）。 */
export function shortPath(value, max = 46) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  const head = text.slice(0, Math.max(6, Math.floor(max * 0.35)));
  const tail = text.slice(-(max - head.length - 1));
  return `${head}…${tail}`;
}

/** 「a.txt」或「a.txt 等 3 个文件」。 */
export function pathListText(paths, total) {
  const list = Array.isArray(paths) ? paths.filter((item) => typeof item === 'string' && item !== '') : [];
  const count = typeof total === 'number' && total > 0 ? total : list.length;
  if (list.length === 0) return '（无文件）';
  if (count <= 1) return shortPath(list[0]);
  return `${shortPath(list[0])} 等 ${count} 个文件`;
}

/** 时间：同一天只显示时分，跨天显示日期。 */
export function timeText(ms) {
  const date = new Date(ms);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return sameDay ? `${hh}:${mm}` : `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

/** 日志时间：必须带日期（比赛可能跨好几天）；同一年只显示 MM-DD。 */
export function dateTimeText(ms) {
  const date = new Date(ms);
  const now = new Date();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}-`;
  return `${year}${mm}-${dd} ${hh}:${mi}`;
}

/** 文件大小。 */
export function sizeText(size) {
  if (size === null || size === undefined) return '';
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}K`;
  return `${(size / 1024 / 1024).toFixed(1)}M`;
}
