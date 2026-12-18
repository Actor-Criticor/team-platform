/**
 * HTTP / Agent 层共享的依赖类型。
 *
 * 抽出来是为了解耦：`services.ts`（业务操作）与 `http.ts`（人用的 REST）、
 * `agent.ts`（AI 用的固定动作通道）都依赖同一份接口，而不是互相 import。
 *
 * @module teamd/http-types
 */
import type { CenterDeps } from './center.ts';
import type { Ledger } from '../../packages/core/ledger.ts';
import type { SubmitService } from '../../packages/core/submit.ts';
import type { WorkstateTracker } from '../../packages/core/workstate.ts';
import type { SyncEngine } from '../../packages/sync/engine.ts';
import type { CAS, EventBus, Logger, Store } from '../../packages/protocol/contracts.ts';
import type {
  PresenceState,
  Project,
  Submission,
  TeamConfig,
} from '../../packages/protocol/types.ts';

/** 算力模块对 HTTP 层暴露的最小面（关闭时传 null）。 */
export type ComputeSurface = {
  enabled: boolean;
  setState(state: PresenceState): void;
  status(): unknown;
  /** 本机当前代持的任务（被别的机器征集过来跑） */
  jobs(): Array<Record<string, unknown>>;
  /** 终止一个代持任务（强杀，不可续跑的风险由界面提示） */
  kill(jobId: string): boolean;
};

/** 业务服务层依赖：由 teamd/main.ts 组装，算力与同步都是可选件。 */
export type HttpDeps = {
  config: TeamConfig;
  store: Store;
  cas: CAS;
  bus: EventBus;
  ledger: Ledger;
  log: Logger;
  compute: ComputeSurface | null;
  state(): {
    projectId: string | null;
    tracker: WorkstateTracker | null;
    submit: SubmitService | null;
    sync: SyncEngine | null;
  };
  agentId(): string;
  buildInvite(project: Project): string;
  createProject(input: {
    name: string;
    displayName?: string;
    deviceName?: string;
    /** 新队伍必须带团队仓库；缺省仅供旧项目/测试兼容 */
    cloud?: unknown;
  }): Promise<{
    project: Project;
    invite: string;
  }>;
  joinProject(input: {
    invite: string;
    displayName?: string;
    deviceName?: string;
    preview?: boolean;
  }): Promise<{
    projectName: string;
    projectId: string;
    memberId: string;
  }>;
  /** 旧项目一次性绑定团队仓库（已绑定返回 409） */
  setCloud(input: unknown): Promise<Record<string, unknown>>;
  /** 把主干里有、工作副本里没有的文件落到磁盘（绝不覆盖本地已有文件） */
  materializeSnapshot(): number;
  remind(submission: Submission): void;
  /** 消息中心 / 算力协商的数据依赖（未加入项目时为 null，但接口仍可用） */
  center: CenterDeps;
  /** 把冲突两边的文件落盘到工作区（负责人本地对比用） */
  materializeConflict(conflictId: string): { dir: string; earlier: number; later: number };
  /** 本地基线自愈（新节点 join 竞态兜底） */
  healBase?(): void;
  /** 仓库位置与本地状态（工作台「仓库位置」入口） */
  repo(): Record<string, unknown>;
  setRepo(subdir: string): Promise<Record<string, unknown>>;
  /** 递归列文件（提交整个文件夹） */
  repoFiles(relDir: string): { path: string; files: string[]; total: number; truncated: boolean };
  repoDir(relDir: string): {
    path: string;
    parent: string | null;
    entries: Array<{ name: string; path: string; kind: 'dir' | 'file'; size: number | null }>;
    truncated: boolean;
  };
  /** 设备级算力开关（开启装载模块，关闭卸载） */
  setComputeEnabled(enabled: boolean): Promise<{ enabled: boolean }>;
  /** 主干提交记录 + 退回记录（变动日志，按时间倒序） */
  changeLog(limit: number): Array<Record<string, unknown>>;
  /** 在仓库里新建目录（文件选择器用） */
  repoMkdir(path: string): { path: string; root: string };
};
