/**
 * 邀请包编解码。
 *
 * 格式：`TEAM1:<base64url(JSON)>`，内容是项目名 + 项目 ID + 密钥 + 若干 Hub 地址。
 * 安全定位：**不防爆破**，只保证"不会误入别的队伍"——成员加入前会先看到项目名确认。
 *
 * @module teamd/invite
 */
import { bootstrapUrls } from '../../packages/platform/net.ts';
import type { InvitePackage, Project } from '../../packages/protocol/types.ts';

const PREFIX = 'TEAM1:';

/**
 * 生成邀请包。
 * @param project 项目
 * @param port 本机 teamd 端口（用于补全 bootstrap 地址）
 */
export function buildInvite(project: Project, port: number): string {
  const invite: InvitePackage = {
    projectName: project.name,
    projectId: project.projectId,
    secret: project.inviteSecret,
    hubUrls: bootstrapUrls(port, project.hubUrls),
  };
  return `${PREFIX}${Buffer.from(JSON.stringify(invite), 'utf8').toString('base64url')}`;
}

/**
 * 解析邀请包；格式不对时抛可读错误。
 * @param text 粘贴的邀请包文本
 */
export function parseInvite(text: string): InvitePackage {
  const trimmed = text.trim();
  if (!trimmed.startsWith(PREFIX)) throw new Error('邀请包格式不对（应以 TEAM1: 开头）');
  const json = Buffer.from(trimmed.slice(PREFIX.length), 'base64url').toString('utf8');
  const parsed = JSON.parse(json) as InvitePackage;
  if (!parsed.projectId || !parsed.projectName || !Array.isArray(parsed.hubUrls)) {
    throw new Error('邀请包内容不完整');
  }
  return parsed;
}
