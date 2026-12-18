/**
 * 邀请包编解码。
 *
 * 格式：`TEAM1:<base64url(JSON)>`，内容是项目名 + 项目 ID + 密钥 + 若干 Hub 地址
 * + 团队仓库配置（Gitee）。0.4.0 起新建队伍的邀请包必带团队仓库；
 * 0.3.5 及更早的旧邀请包没有 cloud 字段，仍可解析（旧项目兼容路径）。
 *
 * 安全定位：**不防爆破**，只保证"不会误入别的队伍"——成员加入前会先看到项目名确认。
 * 令牌在邀请包里，等于"能进仓库的凭证"：只发给队友，不要发群里/公开。
 *
 * @module teamd/invite
 */
import { bootstrapUrls } from '../../packages/platform/net.ts';
import type { CloudSettings, InvitePackage, Project } from '../../packages/protocol/types.ts';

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
    ...(project.cloud === undefined ? {} : { cloud: project.cloud }),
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
  if (parsed.cloud !== undefined && parsed.cloud !== null) {
    const cloud = parsed.cloud as Partial<CloudSettings>;
    // 0.4.0 起只认 Gitee；旧包里的 GitHub 配置不再支持。
    if (
      cloud.provider !== 'gitee' ||
      typeof cloud.owner !== 'string' ||
      cloud.owner === '' ||
      typeof cloud.repo !== 'string' ||
      cloud.repo === '' ||
      typeof cloud.token !== 'string' ||
      cloud.token === ''
    ) {
      throw new Error('邀请包里的团队仓库配置不完整（只支持 Gitee）');
    }
    parsed.cloud = {
      provider: 'gitee',
      owner: cloud.owner,
      repo: cloud.repo,
      token: cloud.token,
      ...(typeof cloud.branch === 'string' && cloud.branch !== '' ? { branch: cloud.branch } : {}),
      ...(typeof cloud.apiBase === 'string' && cloud.apiBase !== '' ? { apiBase: cloud.apiBase } : {}),
    };
  } else {
    delete parsed.cloud;
  }
  return parsed;
}
