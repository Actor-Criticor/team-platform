/**
 * platform 统一导出。
 * 这是全仓唯一允许直接接触 node:fs / os / child_process 的地方（含本目录内部）。
 */
export * from './path.ts';
export * from './encoding.ts';
export * from './file.ts';
export * from './process.ts';
export * from './clock.ts';
export * from './net.ts';

export const PLATFORM_NAME = ((): string => {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return process.platform;
})();
