/**
 * 贪心匹配：借多少算力由算法决定，人只说上限与时长。
 * 规则：优先单机满足 → 不够则拼多台 → 总可得不足 50% 直接判失败。
 */
export type ResourceNeed = { jobId: string; cpu: number; memoryMb: number; expectedMs?: number };

export type Offer = {
  nodeId: string;
  /** 可用于出借的核数（已扣掉本机预留） */
  cpu: number;
  memoryMb: number;
  /** 租期（毫秒），0 或省略表示按默认值 */
  leaseMs?: number;
  /** 不可中断的任务不允许被抢占 */
  interruptible?: boolean;
};

export type Allocation = {
  jobId: string;
  nodeId: string;
  cpu: number;
  memoryMb: number;
};

export type MatchResult = {
  ok: boolean;
  ratio: number;
  allocations: Allocation[];
  unmet: { jobId: string; cpu: number; memoryMb: number }[];
  reason: string;
};

export const MIN_ACCEPT_RATIO = 0.5;

/**
 * 单任务分配：先找能一台吃下的，再按可用量拼接。
 * @param need 单任务需求
 * @param offers 可用机器（会被复制，不修改入参）
 */
export function allocateOne(need: ResourceNeed, offers: Offer[]): { allocations: Allocation[]; ratio: number; reason: string } {
  const free = offers.map((offer) => ({ ...offer, cpu: offer.cpu, memoryMb: offer.memoryMb }));
  const single = free
    .filter((offer) => offer.cpu >= need.cpu && offer.memoryMb >= need.memoryMb)
    .sort((a, b) => b.cpu - a.cpu)[0];
  if (single !== undefined) {
    return {
      allocations: [{ jobId: need.jobId, nodeId: single.nodeId, cpu: need.cpu, memoryMb: need.memoryMb }],
      ratio: 1,
      reason: `单机满足：${single.nodeId}`,
    };
  }

  // 拼接：按余量比例切分，单台分到的块不得小于需求的 10%
  const totalCpu = free.reduce((sum, offer) => sum + offer.cpu, 0);
  const totalMem = free.reduce((sum, offer) => sum + offer.memoryMb, 0);
  const ratio = Math.min(totalCpu > 0 ? totalCpu / need.cpu : 0, totalMem > 0 ? totalMem / need.memoryMb : 0);
  if (ratio < MIN_ACCEPT_RATIO) {
    return {
      allocations: [],
      ratio: Number(ratio.toFixed(3)),
      reason: `可得算力只有需求的 ${Math.round(ratio * 100)}%，低于 50% 门槛，判失败`,
    };
  }

  const allocations: Allocation[] = [];
  let remainingCpu = need.cpu;
  let remainingMem = need.memoryMb;
  const sorted = [...free].sort((a, b) => b.cpu - a.cpu);
  for (const offer of sorted) {
    if (remainingCpu <= 0 && remainingMem <= 0) break;
    const cpuShare = Math.min(offer.cpu, remainingCpu);
    const memShare = Math.min(offer.memoryMb, remainingMem);
    if (cpuShare <= 0 && memShare <= 0) continue;
    if (cpuShare < need.cpu * 0.1 && memShare < need.memoryMb * 0.1) continue;
    allocations.push({ jobId: need.jobId, nodeId: offer.nodeId, cpu: cpuShare, memoryMb: memShare });
    remainingCpu -= cpuShare;
    remainingMem -= memShare;
  }
  if (allocations.length === 0) {
    return { allocations: [], ratio: Number(ratio.toFixed(3)), reason: '没有机器能提供有效分片' };
  }
  return {
    allocations,
    ratio: Number(ratio.toFixed(3)),
    reason: `拼 ${allocations.length} 台：${allocations.map((item) => `${item.nodeId}(${item.cpu}核)`).join(' + ')}`,
  };
}

/** 多任务：需求从大到小贪心，失败的任务进 unmet。 */
export function matchGreedy(
  needs: ResourceNeed[],
  offers: Offer[],
  options: { minRatio?: number } = {},
): MatchResult {
  const minRatio = options.minRatio ?? MIN_ACCEPT_RATIO;
  const capacity = offers.map((offer) => ({ ...offer }));
  const allocations: Allocation[] = [];
  const unmet: MatchResult['unmet'] = [];

  const ordered = [...needs].sort((a, b) => b.cpu - a.cpu || b.memoryMb - a.memoryMb);
  for (const need of ordered) {
    const result = allocateOne(need, capacity);
    if (result.ratio < minRatio || result.allocations.length === 0) {
      unmet.push({ jobId: need.jobId, cpu: need.cpu, memoryMb: need.memoryMb });
      continue;
    }
    for (const allocation of result.allocations) {
      const target = capacity.find((offer) => offer.nodeId === allocation.nodeId);
      if (target === undefined) continue;
      target.cpu -= allocation.cpu;
      target.memoryMb -= allocation.memoryMb;
      allocations.push(allocation);
    }
  }

  const totalNeeded = needs.reduce((sum, need) => sum + need.cpu, 0);
  const totalAllocated = allocations.reduce((sum, item) => sum + item.cpu, 0);
  const ratio = totalNeeded === 0 ? 1 : totalAllocated / totalNeeded;
  const ok = unmet.length === 0 || ratio >= minRatio;
  return {
    ok,
    ratio: Number(ratio.toFixed(3)),
    allocations,
    unmet,
    reason: ok
      ? unmet.length === 0
        ? '全部满足'
        : `满足 ${Math.round(ratio * 100)}%，${unmet.length} 个任务需重排`
      : `只能满足 ${Math.round(ratio * 100)}%，低于 ${Math.round(minRatio * 100)}% 门槛`,
  };
}

/** 汇总某台机器被分走多少，用于租约生成。 */
export function groupByNode(allocations: Allocation[]): Map<string, { cpu: number; memoryMb: number }> {
  const map = new Map<string, { cpu: number; memoryMb: number }>();
  for (const allocation of allocations) {
    const current = map.get(allocation.nodeId) ?? { cpu: 0, memoryMb: 0 };
    map.set(allocation.nodeId, {
      cpu: current.cpu + allocation.cpu,
      memoryMb: current.memoryMb + allocation.memoryMb,
    });
  }
  return map;
}
