// 阵列调度计划：用同一工位的实际摆放耗时、暖机、读数跨度与订单下架/截止时点，
// 比较“旧组优先”与“下一单优先”两种安排。只做计算与解释，物理动作由现场回报闭环。
import { num } from './domain.mjs';

const minute = (n) => Math.round(n * 10) / 10;

/**
 * 计算一趟阵列行程的时间账。
 * trip: { array, fromRack, toRack, depths:[...], decideAt, operationMinutes? }
 */
export function simulateTrip({ config, currentRack, targetRack, depths, decideAt, operationMinutes = null, phase = 'initial' }) {
  const moveMinutes = operationMinutes ?? (targetRack === currentRack ? 0 : num(config.repositionMinutes, 3));
  // 重新启用内层通道的同架重摆也按现场 reposition 的实际摆放跨度计（可显式覆盖）。
  const placementMinutes = phase === 'retest' ? 0 : moveMinutes;
  const placementAt = minute(num(decideAt) + placementMinutes);
  const warmupMinutes = phase === 'retest' ? 0 : num(config.warmupMinutes, 4);
  const warmupEnd = minute(placementAt + warmupMinutes);
  const workloadMinutes = Math.max(...depths.map((d) => num(config.runMinutes?.[d], d === 0 ? num(config.topRunMinutes, 1) : d === 1 ? 14 : 16)));
  const readingStart = warmupEnd;
  const readingEnd = minute(readingStart + workloadMinutes);
  return {
    targetRack, depths: [...depths], phase,
    decideAt: num(decideAt),
    placementMinutes, warmupMinutes, workloadMinutes,
    placementAt, warmupEnd, readingStart, readingEnd,
    windowEnd: num(config.arrayWindowEnd, 46),
    feasibleWindow: readingEnd <= num(config.arrayWindowEnd, 46) + 1e-9,
  };
}

/**
 * 生成两种优先级策略下的行程序列与可行性解释。
 * report: evaluateLedger 的结果；now: 决策时钟（模拟分钟）。
 */
export function buildPlan({ report, config, now, policy = 'next-priority', arrayId = config.arrayId ?? 'P3' }) {
  const asOf = num(now ?? report?.asOf ?? 0);
  const ep = report?.timeline?.episodes ?? [];
  const active = [...ep].reverse().find((e) => !Number.isFinite(e.end)) ?? ep.sort((a, b) => b.start - a.start)[0] ?? null;
  const currentRack = active?.rack ?? null;
  const currentSince = active?.start ?? null;

  const reqByOrder = new Map();
  for (const r of report?.requirements ?? []) {
    if (!reqByOrder.has(r.orderId)) reqByOrder.set(r.orderId, { orderId: r.orderId, orderLabel: r.orderLabel, acceptsSegmented: r.acceptsSegmented, requirements: [] });
    reqByOrder.get(r.orderId).requirements.push(r);
  }
  const orders = [...reqByOrder.values()];

  const workFor = (orderId) => {
    const group = reqByOrder.get(orderId);
    if (!group) return { depths: [], items: [] };
    const items = group.requirements.filter((r) => !['released', 'qualified', 'preaccepted'].includes(r.status));
    // 阵列只需为“尚无独立/合格覆盖”的深度占位；同一次置架多通道同时记录，耗时取最深。
    const depths = [...new Set(items.map((r) => r.depth))].sort((a, b) => a - b);
    return { depths, items };
  };

  // 业务上已知的两张订单：旧组 O-OLD（R1，可分段交）与下一单 O-NEXT（R2，整架独立核定）。
  const oldOrder = orders.find((o) => /OLD|旧/.test(o.orderId + o.orderLabel)) ?? orders[0] ?? null;
  const nextOrder = orders.find((o) => o !== oldOrder) ?? null;

  const makeSequence = (first) => {
    const seq = [];
    let rack = currentRack;
    let clock = asOf;
    for (const kind of first) {
      const order = kind === 'old' ? oldOrder : nextOrder;
      if (!order) continue;
      const work = workFor(order.orderId);
      if (!work.depths.length) {
        seq.push({ kind, orderId: order.orderId, skipped: true, reason: '所需深度均已有合格/独立/已办理覆盖' });
        continue;
      }
      // 每一趟新置架都计实际摆放跨度（跨排换位或同架重新启用内层通道的重摆）。
      const trip = simulateTrip({
        config, currentRack: rack, targetRack: order.requirements[0]?.rack ?? rack,
        depths: work.depths, decideAt: clock,
        operationMinutes: num(config.repositionMinutes, 3),
      });
      const orderCfg = config.orders?.find((o) => o.id === order.orderId) ?? {};
      const pickupAt = orderCfg.pickupAt ?? (kind === 'next' ? config.pickupAt : null);
      const cutoff = orderCfg.cutoff ?? (kind === 'next' ? config.nextCutoff ?? null : null);
      const constraints = [];
      if (!trip.feasibleWindow) constraints.push(`读数结束 ${trip.readingEnd} 晚于阵列窗口 ${trip.windowEnd}`);
      if (pickupAt != null && trip.readingEnd > pickupAt + 1e-9) constraints.push(`读数结束 ${trip.readingEnd} 赶不上下架时点 ${pickupAt}（余量 ${minute(pickupAt - trip.readingEnd)}）`);
      if (cutoff != null && trip.readingEnd > cutoff + 1e-9) constraints.push(`晚于验收截止 ${cutoff}`);
      seq.push({
        kind, orderId: order.orderId, orderLabel: order.orderLabel,
        unit: order.requirements[0]?.unit ?? null, rack: trip.targetRack, toRack: trip.targetRack,
        ...trip, pickupAt, cutoff,
        slackPickup: pickupAt != null ? minute(pickupAt - trip.readingEnd) : null,
        feasible: constraints.length === 0,
        constraints,
        covers: work.items.map((r) => ({ unit: r.unit, depth: r.depth, status: r.status, requiredMinutes: r.requiredMinutes })),
      });
      rack = trip.targetRack;
      clock = trip.readingEnd; // 下一趟最早从本趟读数结束后开始（再计摆放+暖机）
    }
    return seq;
  };

  const options = {
    'next-priority': makeSequence(['next', 'old']),
    'old-priority': makeSequence(['old', 'next']),
  };

  // 第二趟的机会成本要把“转场摆放+暖机+最深读数”全额计入。
  const annotateOpportunity = (seq) => {
    for (let i = 1; i < seq.length; i++) {
      const trip = seq[i];
      if (trip.skipped) continue;
      const first = seq[i - 1];
      const earliestSecond = simulateTrip({
        config, currentRack: first.rack, targetRack: trip.targetRack,
        depths: trip.depths, decideAt: first.readingEnd,
      });
      trip.earliestAfterPrevious = earliestSecond.readingEnd;
      if (!trip.feasible) {
        trip.waitingReason = `若前一趟占用阵列至 ${first.readingEnd}，本趟最早完整读数结束为 ${earliestSecond.readingEnd}，超过窗口/下架/截止；余段只能等下一次新覆盖并重新计时`;
      }
    }
  };
  annotateOpportunity(options['next-priority']);
  annotateOpportunity(options['old-priority']);

  const chosenKey = policy === 'old-priority' ? 'old-priority' : 'next-priority';
  const chosenSeq = options[chosenKey];
  const chosen = chosenSeq.find((t) => !t.skipped) ?? null;

  const explanation = [];
  explanation.push(`决策时钟 ${asOf}；阵列 ${arrayId} 当前位于 ${currentRack ?? '未知'}（置架起点 ${currentSince ?? '—'}）。`);
  if (chosen) {
    explanation.push(`按策略「${chosenKey === 'old-priority' ? '旧组优先' : '下一单优先'}」：${chosen.orderLabel} → ${chosen.rack}，需覆盖深度 [${chosen.depths.join(',')}]，最深读数跨度 ${chosen.workloadMinutes} 分钟。`);
    explanation.push(`时间账：决策 ${chosen.decideAt} + 实际摆放 ${chosen.placementMinutes} = 置架 ${chosen.placementAt}；暖机 ${chosen.warmupMinutes}（不计验收证据）→ 暖机结束 ${chosen.warmupEnd}；读数至 ${chosen.readingEnd}。`);
    if (chosen.slackPickup != null) explanation.push(`距下架时点 ${chosen.pickupAt} 余 ${chosen.slackPickup} 分钟；阵列窗口结束 ${chosen.windowEnd}。`);
    if (chosen.feasible) explanation.push('本趟在同一工位的剩余摆放/暖机/读数跨度内可完成。');
    else explanation.push(`本趟不可行：${chosen.constraints.join('；')}。`);
  }
  const otherKey = chosenKey === 'old-priority' ? 'next-priority' : 'old-priority';
  const other = options[otherKey];
  const otherFirst = other.find((t) => !t.skipped);
  const otherSecond = other.find((t) => !t.skipped && t !== otherFirst);
  if (otherSecond && !otherSecond.feasible) {
    explanation.push(`反向选择「${otherKey === 'old-priority' ? '旧组优先' : '下一单优先'}」时，${otherSecond.orderLabel} 的余段最早 ${otherSecond.earliestAfterPrevious} 才能读完，${otherSecond.waitingReason ?? otherSecond.constraints.join('；')}。`);
  }
  explanation.push('两份订单不会被同时写成完成：只有实际取得暖机后在温区内的完整跨度并经引擎判定，才可出凭据；被让出的一方仅办理其独立已有的实物验收，余段重新计时。');

  return {
    now: asOf, policy: chosenKey, arrayId, currentRack, currentSince,
    options, chosen, explanation,
    retestCandidates: (report?.requirements ?? [])
      .filter((r) => ['none', 'insufficient', 'breached', 'conditional'].includes(r.status))
      .map((r) => ({ orderId: r.orderId, unit: r.unit, rack: r.rack, depth: r.depth, status: r.status, action: r.action, reason: r.rationale[0] ?? '' })),
  };
}

/** 阈值/扰动后的补测行程：阵列已在位且已暖透时不再计摆放与暖机。 */
export function planRetest({ report, config, retest, at }) {
  const req = report.requirements.find((r) => r.unit === retest.unit && Number(r.depth) === Number(retest.depth));
  const depths = [Number(retest.depth)];
  const trip = simulateTrip({
    config,
    currentRack: retest.rack ?? req?.rack,
    targetRack: retest.rack ?? req?.rack,
    depths,
    decideAt: num(at ?? report.asOf),
    phase: 'retest',
  });
  return {
    retestId: retest.id, unit: retest.unit, rack: retest.rack ?? req?.rack, depth: Number(retest.depth),
    ...trip,
    reason: retest.reason ?? retest.reasonCode ?? '补测',
    note: '补测从实际开始读数起计完整跨度；若再次被开门/空档切断，连续计时重新开始',
  };
}
