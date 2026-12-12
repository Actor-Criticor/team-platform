/**
 * 租约：一次借出的授权（资源量、时长、可中断性）。
 * 到期不是「不借」，而是回到「下次需询问」——任务不被强杀。
 */
export type Lease = {
  leaseId: string;
  nodeId: string;
  borrower: string;
  cpu: number;
  memoryMb: number;
  grantedAt: number;
  expiresAt: number;
  interruptible: boolean;
  remindedAt: number | null;
  revokedAt: number | null;
  revokeReason: string | null;
};

export type LeaseInput = {
  nodeId: string;
  borrower: string;
  cpu: number;
  memoryMb: number;
  minutes: number;
  interruptible?: boolean;
};

export const REMIND_BEFORE_MS = 5 * 60 * 1000;

export class LeaseBook {
  private leases = new Map<string, Lease>();
  private seq = 0;
  private now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  grant(input: LeaseInput): Lease {
    if (input.cpu <= 0 || input.memoryMb <= 0) throw new Error('租约资源量必须为正数');
    if (input.minutes <= 0) throw new Error('租约时长必须为正数');
    this.seq += 1;
    const now = this.now();
    const lease: Lease = {
      leaseId: `lease_${now.toString(36)}_${this.seq}`,
      nodeId: input.nodeId,
      borrower: input.borrower,
      cpu: input.cpu,
      memoryMb: input.memoryMb,
      grantedAt: now,
      expiresAt: now + input.minutes * 60_000,
      interruptible: input.interruptible ?? false,
      remindedAt: null,
      revokedAt: null,
      revokeReason: null,
    };
    this.leases.set(lease.leaseId, lease);
    return lease;
  }

  get(leaseId: string): Lease | null {
    return this.leases.get(leaseId) ?? null;
  }

  active(nodeId?: string): Lease[] {
    return Array.from(this.leases.values()).filter(
      (lease) => lease.revokedAt === null && (nodeId === undefined || lease.nodeId === nodeId),
    );
  }

  /** 本机当前被占用的资源合计（用于护栏判断）。 */
  usage(nodeId: string): { cpu: number; memoryMb: number } {
    return this.active(nodeId).reduce(
      (sum, lease) => ({ cpu: sum.cpu + lease.cpu, memoryMb: sum.memoryMb + lease.memoryMb }),
      { cpu: 0, memoryMb: 0 },
    );
  }

  revoke(leaseId: string, reason: string): Lease | null {
    const lease = this.leases.get(leaseId);
    if (lease === undefined) return null;
    if (lease.revokedAt !== null) return lease;
    lease.revokedAt = this.now();
    lease.revokeReason = reason;
    return lease;
  }

  extend(leaseId: string, minutes: number): Lease | null {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.revokedAt !== null) return null;
    lease.expiresAt += Math.max(1, minutes) * 60_000;
    return lease;
  }

  /**
   * 时钟推进：返回即将到期（默认 5 分钟内）与已到期的租约。
   * 已到期只是「下次需询问」，绝不在这里强杀任务。
   */
  tick(now = this.now()): { reminders: Lease[]; expired: Lease[] } {
    const reminders: Lease[] = [];
    const expired: Lease[] = [];
    for (const lease of this.active()) {
      if (now >= lease.expiresAt) {
        expired.push(lease);
        continue;
      }
      if (now >= lease.expiresAt - REMIND_BEFORE_MS && lease.remindedAt === null) {
        lease.remindedAt = now;
        reminders.push(lease);
      }
    }
    return { reminders, expired };
  }

  /**
   * 任务预估时长超过剩余租期时：
   * 允许延长 → 延长到跑完；不允许 → 按可中断性处理（这里只给建议）。
   */
  advise(leaseId: string, expectedMs: number, allowExtend: boolean): { extended: boolean; advice: string } {
    const lease = this.leases.get(leaseId);
    if (lease === null) return { extended: false, advice: '租约不存在' };
    const remaining = lease.expiresAt - this.now();
    if (expectedMs <= remaining) return { extended: false, advice: '剩余租期足够' };
    if (allowExtend) {
      const extraMinutes = Math.ceil((expectedMs - remaining) / 60_000);
      this.extend(leaseId, extraMinutes);
      return { extended: true, advice: `已延长 ${extraMinutes} 分钟至任务跑完` };
    }
    if (lease.interruptible) {
      return { extended: false, advice: '不允许延长：到期后暂停并保留 checkpoint，可原地续跑或迁到别处续跑' };
    }
    return { extended: false, advice: '不允许延长：任务不可中断，到期后由 Owner 选「等」或「强杀」' };
  }
}
