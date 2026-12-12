/**
 * 工具注册表：MCP 与 HTTP 共用同一份工具定义。
 *
 * 之所以单独成文件：模块（如算力）在启动时向这里注册工具，
 * 而 HTTP / MCP 两个出口都从同一张表读取，避免两处各写一份工具清单。
 *
 * @module teamd/tool-registry
 */
import type { ToolDef } from '../../packages/protocol/contracts.ts';

export class ToolRegistry {
  private map = new Map<string, ToolDef>();

  register(tool: ToolDef): void {
    this.map.set(tool.name, tool);
  }

  list(): ToolDef[] {
    return Array.from(this.map.values());
  }

  has(name: string): boolean {
    return this.map.has(name);
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.map.get(name);
    if (tool === undefined) throw new Error(`工具未注册：${name}`);
    return tool.handler(args);
  }
}
