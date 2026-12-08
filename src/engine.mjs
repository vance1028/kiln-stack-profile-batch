// 干燥资格判定引擎（纯函数）。
//
// 核心现场规则（见 docs/qualification.md）：
//  1. 严格按物理 depth 归集；两个重叠的顶层样本（summary g* 与阵列 P3 的 0 层）
//     只能互相印证 0 层，绝不能冒充 1/2 层独立监测。
//  2. 阵列置架后的 warmup 段不能提供独立验收证据；mount.depths 未启用的深度
//     扫描实值保留为条件证据，不能单独闭合 requiredRun。
//  3. 读数空档分三类：
//       - missing-readings：长度 <= allowGap 且无扰动叠加，可桥接连续性；
//       - conditional-gap ：短空档但叠加开门/换位/重启/配置未启用，给条件范围，
//                          保守地切断连续计时；
//       - worst-gap      ：超过 allowGap，或被裁定为最差空档，必须重新计入、重新计时。
//  4. 阵列实际换位（同阵列新 mount 或 unmount）结束旧工位 episode 时，为其到过的
//     深度保留 depthLagMins 滞后边界；新工位的测温不得冲销旧层暴露。
//  5. 已由 credential / 带见证 handoff 办理的 (unit,depth) 为 released，冻结当时
//     区间与阵列，后续开门/改阈值不得把它退回待办批次。
import { normalizeRack, num, round1 } from './domain.mjs';

export function maxSimAt(records = []) {
  let m = 0;
  for (const r of records) m = Math.max(m, num(r.at, 0), num(r.since, 0));
  return m;
}

function resolveOrders(records, config) {
  const map = new Map();
  for (const o of config.orders ?? []) map.set(o.id, { ...o });
  for (const r of records) {
    if (r.kind === 'order' && r.id) map.set(r.id, { ...(map.get(r.id) ?? {}), ...r });
  }
  return [...map.values()];
}

export function resolveReleased(records) {
  const map = new Map();
  const put = (unit, depth, info) => {
    if (!unit || depth == null) return;
    const key = `${unit}#${Number(depth)}`;
    if (!map.has(key)) map.set(key, info);
  };
  for (const r of records) {
    if (r.kind === 'credential') {
      for (const it of r.items ?? []) {
        const depths = Array.isArray(it.depths) ? it.depths : [it.depth];
        for (const d of depths) put(it.unit, d, { kind: 'credential', id: r.id, eid: r.eid, at: r.at, by: r.by ?? r.issuedBy ?? null });
      }
    }
    if (r.kind === 'handoff' && r.witness !== false &&
        ['held', 'released', 'scanned', 'confirmed'].includes(r.stage)) {
      for (const d of r.range ?? []) {
        put(r.unit, d, { kind: 'handoff', id: r.id ?? null, eid: r.eid, at: r.at, by: r.who ?? null, stage: r.stage });
      }
    }
  }
  return map;
}

/** 构建工位时间线：阵列置架 episode、门状态区间、遮挡片区间、扰动区间、滞后边界。 */
export function buildTimeline(records, config, asOf) {
  const samples = records.filter((r) => r.kind === 'sample');

  const mounts = records
    .filter((r) => r.kind === 'mount')
    .map((r) => ({
      eid: r.eid, seq: r.seq,
      rack: normalizeRack(r.rack),
      array: r.array ?? config.arrayId ?? 'P3',
      depths: (r.depths ?? []).map(Number).filter(Number.isInteger).sort((a, b) => a - b),
      since: num(r.since ?? r.at),
      at: num(r.at),
      observed: r.observed !== false,
    }))
    .sort((a, b) => a.since - b.since || a.seq - b.seq);

  const byArray = new Map();
  for (const m of mounts) {
    if (!byArray.has(m.array)) byArray.set(m.array, []);
    byArray.get(m.array).push(m);
  }

  const episodes = [];
  for (const [array, list] of byArray) {
    list.forEach((m, i) => {
      const next = list[i + 1] ?? null;
      let end = next ? next.since : Infinity;
      let endReason = next ? (next.rack !== m.rack ? 'move' : 'reseat') : 'open';
      for (const u of records) {
        if (u.kind !== 'unmount') continue;
        if ((u.array ?? array) !== array) continue;
        if (normalizeRack(u.rack) !== m.rack) continue;
        const t = num(u.at);
        if (t >= m.since && t < end) { end = t; endReason = 'removed'; }
      }
      episodes.push({
        id: `EP-${String(m.eid).slice(0, 10)}`,
        array, rack: m.rack, depths: m.depths,
        start: m.since, end, endReason,
        mountEid: m.eid, observed: m.observed,
        nextRack: next?.rack ?? null,
      });
    });
  }

  // 门：open/closed 配对；未关则延续到 asOf（条件范围按“仍开启”处理）。
  const doors = [];
  const openDoors = new Map();
  for (const d of records.filter((r) => r.kind === 'door').sort((a, b) => num(a.at) - num(b.at) || a.seq - b.seq)) {
    const rack = normalizeRack(config.drawerMap?.[d.drawer] ?? d.drawer ?? d.rack);
    const t = num(d.at);
    if (d.state === 'open') {
      if (!openDoors.has(rack)) openDoors.set(rack, { start: t, ref: d.eid, at: t });
    } else if (openDoors.has(rack)) {
      const o = openDoors.get(rack);
      doors.push({ rack, start: o.start, end: t, ref: o.ref, closeRef: d.eid });
      openDoors.delete(rack);
    }
  }
  for (const [rack, o] of openDoors) {
    doors.push({ rack, start: o.start, end: Infinity, ref: o.ref, stillOpen: true });
  }

  // 合成遮挡片：placed/removed 配对。
  const sheets = [];
  const openSheets = new Map();
  for (const s of records.filter((r) => r.kind === 'sheet').sort((a, b) => num(a.at) - num(b.at) || a.seq - b.seq)) {
    const rack = normalizeRack(s.rack);
    const t = num(s.at ?? s.placedAt);
    if (s.state === 'placed' || s.state === 'place') {
      if (!openSheets.has(s.sheet)) openSheets.set(s.sheet, { ...s, rack, start: t });
    } else if (openSheets.has(s.sheet)) {
      const o = openSheets.get(s.sheet);
      sheets.push({ id: s.sheet, rack, depths: (s.depths ?? o.depths ?? []).map(Number), start: o.start, end: t, ref: o.eid });
      openSheets.delete(s.sheet);
    }
  }
  for (const [id, o] of openSheets) {
    sheets.push({ id, rack: o.rack, depths: (o.depths ?? []).map(Number), start: o.start, end: Infinity, ref: o.eid, stillPlaced: true });
  }
  // site.json 里登记的静态遮挡片也纳入。
  for (const oc of config.occlusion ?? []) {
    const rack = normalizeRack(oc.rack);
    if (!sheets.some((s) => s.id === oc.id)) {
      sheets.push({
        id: oc.id, rack, depths: (oc.depths ?? []).map(Number),
        start: num(oc.placedAt, 0), end: oc.removedAt ?? Infinity,
        note: oc.note ?? null, static: true,
      });
    }
  }

  // 扰动区间（用于空档归因）。
  const disturbances = [];
  for (const d of doors) {
    disturbances.push({
      kind: 'door', rack: d.rack, start: d.start,
      end: Number.isFinite(d.end) ? d.end : asOf, ref: d.ref,
      label: `${d.rack} 开门${d.stillOpen ? '后未关' : ''} [${d.start},${Number.isFinite(d.end) ? d.end : '∞'}]`,
    });
  }
  for (const ep of episodes) {
    if (ep.endReason === 'move' && Number.isFinite(ep.end)) {
      disturbances.push({
        kind: 'reposition', array: ep.array, rack: ep.rack,
        start: ep.end - num(config.repositionMinutes, 3), end: ep.end,
        boundaryAt: ep.end, toRack: ep.nextRack, ref: ep.mountEid,
        label: `${ep.array} 由 ${ep.rack} 换往 ${ep.nextRack}，换位完成点 ${ep.end}（即下一工位暖机起点）`,
      });
    }
  }
  for (const st of records.filter((r) => r.kind === 'device-status')) {
    if (['restart', 'history-gap', 'offline', 'reply-lost'].includes(st.status)) {
      disturbances.push({
        kind: st.status === 'restart' ? 'device-restart' : `device-${st.status}`,
        device: st.device, start: num(st.at), end: num(st.at), ref: st.eid,
        label: `设备 ${st.device} ${st.status}${st.detail ? `（${JSON.stringify(st.detail)}）` : ''}`,
      });
    }
  }

  // 滞后边界：episode 结束时，为该阵列到过的每个深度保留 lag 范围。
  const lagBoundaries = [];
  for (const ep of episodes) {
    if (!Number.isFinite(ep.end)) continue;
    const touched = new Set(ep.depths);
    const lastSampleAtByDepth = new Map();
    for (const s of samples) {
      if (s.source !== 'array') continue;
      if (normalizeRack(s.rack) !== ep.rack) continue;
      const t = num(s.at);
      if (t < ep.start - 1 || t > ep.end + 1) continue;
      const d = Number(s.depth);
      touched.add(d);
      const to = num(s.to ?? s.at);
      if (!lastSampleAtByDepth.has(d) || to > lastSampleAtByDepth.get(d)) lastSampleAtByDepth.set(d, to);
    }
    for (const d of [...touched].sort((a, b) => a - b)) {
      const range = config.lag?.[d] ?? [0, 1];
      const [lagLo, lagHi] = [num(range[0], 0), num(range[1], 1)];
      const anchors = [{ type: 'placement-end', at: ep.end, horizon: [ep.end + lagLo, ep.end + lagHi] }];
      const lastTo = lastSampleAtByDepth.get(d);
      if (lastTo != null) anchors.push({ type: 'last-reading-end', at: lastTo, horizon: [lastTo + lagLo, lastTo + lagHi] });
      lagBoundaries.push({
        id: `LB-${ep.id}-D${d}`,
        array: ep.array, rack: ep.rack, depth: d, episodeId: ep.id,
        endedAt: ep.end, endReason: ep.endReason,
        lagRange: [lagLo, lagHi],
        horizon: { earliest: ep.end + lagLo, latest: ep.end + lagHi },
        anchors, preserved: true,
        note: `换位/移出后 ${ep.rack} 深度${d} 的热滞后边界保留（${lagLo}–${lagHi} 分钟）；新工位测温不能冲销旧层暴露`,
      });
    }
  }

  return { mounts, episodes, doors, sheets, disturbances, lagBoundaries };
}

function findEpisode(timeline, sample) {
  const t = num(sample.at);
  const from = num(sample.from ?? sample.at);
  return timeline.episodes.find((ep) =>
    ep.array === (sample.probe ?? 'P3') &&
    ep.rack === normalizeRack(sample.rack) &&
    from >= ep.start - 0.001 &&
    (Number.isFinite(ep.end) ? from < ep.end : true)) ??
    timeline.episodes.find((ep) => ep.rack === normalizeRack(sample.rack) && t >= ep.start && t <= (Number.isFinite(ep.end) ? ep.end + 1 : t + 1));
}

/** 给单条读数打上温区/暖机/通道启用标注。 */
export function annotateSample(s, timeline, config) {
  const band = config.bands?.temperature ?? { min: 0, max: 999 };
  const lo = num(s.lo, NaN);
  const hi = num(s.hi, NaN);
  const inBand = Number.isFinite(lo) && Number.isFinite(hi) && lo >= band.min - 1e-9 && hi <= band.max + 1e-9;
  const breaches = [];
  if (Number.isFinite(lo) && lo < band.min) breaches.push({ side: 'low', value: round1(lo), limit: band.min });
  if (Number.isFinite(hi) && hi > band.max) breaches.push({ side: 'high', value: round1(hi), limit: band.max });

  const reasons = [];
  let acceptanceUsable = inBand;
  let episodeId = null;
  let channelState = 'fixed';

  if (s.source === 'array') {
    channelState = 'array';
    const ep = findEpisode(timeline, s);
    episodeId = ep?.id ?? null;
    if (!ep) {
      acceptanceUsable = false;
      reasons.push('no-active-placement');
    } else {
      const warmEnd = ep.start + num(config.warmupMinutes, 4);
      if (num(s.from ?? s.at) < warmEnd - 1e-9) {
        acceptanceUsable = false;
        reasons.push('within-array-warmup');
      }
      if (!ep.depths.includes(Number(s.depth))) {
        // 扫描针在未由 mount 启用的深度回报的多深实值：真实保留，但属条件证据。
        channelState = 'scan-unconfigured';
        acceptanceUsable = false;
        reasons.push('depth-not-enabled-by-placement');
      }
    }
  }

  return {
    eid: s.eid, seq: s.seq,
    source: s.source, probe: s.probe ?? null, rack: normalizeRack(s.rack),
    depth: Number(s.depth), from: num(s.from), to: num(s.to ?? s.from),
    lo: Number.isFinite(lo) ? round1(lo) : null, hi: Number.isFinite(hi) ? round1(hi) : null,
    at: num(s.at), inBand, breaches, acceptanceUsable, unusableReasons: reasons,
    episodeId, channelState,
    provenance: s.provenance ?? null,
  };
}

function gapId(rack, depth, start, end) {
  return `GAP|${rack}|D${depth}|${round1(start)}|${round1(end)}`;
}

function latestResolution(records, id) {
  let decision = null;
  for (const r of records) {
    if (r.kind === 'gap-resolution' && r.gapId === id) decision = r.decision;
  }
  return decision;
}

function overlapLength(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** 空档归因：返回分类与条件范围。 */
export function classifyGap(gap, timeline, config, records) {
  const minutes = round1(gap.end - gap.start);
  const hits = timeline.disturbances
    .filter((d) => d.rack === gap.rack || d.kind === 'device-restart' || d.kind.startsWith('device-'))
    .filter((d) => overlapLength(gap.start, gap.end, d.start, d.end) > 0)
    .map((d) => ({ kind: d.kind, label: d.label, ref: d.ref ?? null }));

  const adjudicated = latestResolution(records, gap.id);
  let cls;
  if (adjudicated === 'missing-readings') cls = 'missing-readings-adjudicated';
  else if (adjudicated === 'worst-gap') cls = 'worst-gap-adjudicated';
  else if (minutes > num(config.allowGap, 4)) cls = 'worst-gap';
  else if (hits.length > 0) cls = 'conditional-gap';
  else cls = 'missing-readings';

  const isBridge = cls === 'missing-readings' || cls === 'missing-readings-adjudicated';
  return {
    ...gap, minutes,
    classification: cls,
    bridgeable: isBridge,
    causes: hits,
    adjudicated: adjudicated ?? null,
    conditionalRange: {
      gapMinutes: minutes,
      // 空档内无读数：温度可能全程越界，也可能只是通信断头。
      unverifiedMinutes: minutes,
      interpretations: [
        { outcome: 'missing-readings', label: '仅缺少读数，温区按前后实值延续', retain: isBridge },
        { outcome: 'worst-exposure', label: '空档内温度时限可能超界，须按最差空档重计', retain: false },
      ],
    },
  };
}

function buildRuns(annotated, timeline, config, records, rack, depth) {
  const usable = annotated.filter((s) => s.acceptanceUsable).sort((a, b) => a.from - b.from || a.to - b.to);
  const allGaps = [];
  const runs = [];
  let cur = null;

  const pushRun = () => {
    if (!cur) return;
    cur.observedMinutes = round1(unionMinutes(cur.intervals));
    cur.spanMinutes = round1(cur.end - cur.start);
    cur.chains = [...new Set(cur.samples.map((s) => `${s.source}:${s.probe}`))];
    cur.episodeIds = [...new Set(cur.samples.map((s) => s.episodeId).filter(Boolean))];
    runs.push(cur);
    cur = null;
  };

  for (const s of usable) {
    if (!cur) {
      cur = { id: `RUN-${rack}-D${depth}-${s.from}`, rack, depth, start: s.from, end: s.to, intervals: [{ from: s.from, to: s.to }], samples: [s], gaps: [] };
      continue;
    }
    if (s.from <= cur.end) {
      // 重叠/相接：合并实值区间（重叠的顶层双样本在此去重计时）。
      cur.intervals = mergeIntervals([...cur.intervals, { from: s.from, to: s.to }]);
      cur.end = Math.max(cur.end, s.to);
      cur.samples.push(s);
      continue;
    }
    const gap = classifyGap({ id: gapId(rack, depth, cur.end, s.from), rack, start: cur.end, end: s.from }, timeline, config, records);
    allGaps.push(gap);
    if (gap.bridgeable) {
      cur.gaps.push(gap);
      cur.intervals = mergeIntervals([...cur.intervals, { from: s.from, to: s.to }]);
      cur.end = Math.max(cur.end, s.to);
      cur.samples.push(s);
    } else {
      cur.splitGaps = [...(cur.splitGaps ?? []), gap];
      pushRun();
      cur = { id: `RUN-${rack}-D${depth}-${s.from}`, rack, depth, start: s.from, end: s.to, intervals: [{ from: s.from, to: s.to }], samples: [s], gaps: [] };
    }
  }
  pushRun();

  // 被切断的空档也挂到对应需求上（allGaps 已含）；补充每个 run 的 split 关联。
  return { runs, gaps: allGaps };
}

function mergeIntervals(intervals) {
  const sorted = intervals.map((i) => ({ from: num(i.from), to: num(i.to) })).sort((a, b) => a.from - b.from);
  const out = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.from <= last.to) last.to = Math.max(last.to, i.to);
    else out.push({ ...i });
  }
  return out;
}
function unionMinutes(intervals) {
  return intervals.reduce((sum, i) => sum + Math.max(0, i.to - i.from), 0);
}

function evaluateRequirement(args) {
  const { order, unitId, rack, depth, records, config, timeline, asOf, released } = args;
  const key = `${unitId}#${depth}`;
  const release = released.get(key) ?? null;
  const need = num(config.runMinutes?.[depth], depth === 0 ? num(config.topRunMinutes, 1) : depth === 1 ? 14 : 16);

  const rawSamples = records
    .filter((r) => r.kind === 'sample' && normalizeRack(r.rack) === rack && Number(r.depth) === depth)
    .sort((a, b) => num(a.from) - num(b.from) || a.seq - b.seq);
  const evidence = rawSamples.map((s) => annotateSample(s, timeline, config));

  const { runs, gaps } = buildRuns(evidence, timeline, config, records, rack, depth);
  const bestRun = runs.sort((a, b) => b.observedMinutes - a.observedMinutes)[0] ?? null;
  const qualified = !!bestRun && bestRun.observedMinutes + 1e-9 >= need;

  // 跨全部实值（含后来因阈值/通道原因不计入合格的样本）的相邻空档，保留完整间歇史。
  const evidenceGaps = [];
  const sortedEvidence = [...evidence].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < sortedEvidence.length; i++) {
    const prev = sortedEvidence[i - 1];
    const cur = sortedEvidence[i];
    if (cur.from > prev.to + 1e-9) {
      evidenceGaps.push(classifyGap(
        { id: gapId(rack, depth, prev.to, cur.from), rack, start: prev.to, end: cur.from },
        timeline, config, records,
      ));
    }
  }

  const preAccepted = records.some((r) => r.kind === 'acceptance' && r.unit === unitId && Number(r.depth) === depth);
  const retestMap = new Map();
  for (const r of records.filter((x) => x.kind === 'retest' && x.unit === unitId && Number(x.depth) === depth)) {
    retestMap.set(r.id, r); // 同 id 的状态更新以最新记录为准
  }
  const retestList = [...retestMap.values()];
  const openRetestList = retestList.filter((r) => r.status !== 'done');

  const lagBoundary = timeline.lagBoundaries
    .filter((lb) => lb.rack === rack && lb.depth === depth)
    .sort((a, b) => b.endedAt - a.endedAt)[0] ?? null;

  const blockers = [];
  if (!evidence.length) blockers.push('no-reading');
  if (evidence.some((s) => s.breaches.length)) blockers.push('temperature-out-of-band');
  if (evidence.some((s) => s.unusableReasons.includes('within-array-warmup'))) blockers.push('warmup-only');
  if (evidence.some((s) => s.unusableReasons.includes('depth-not-enabled-by-placement'))) blockers.push('channel-not-enabled');
  if (gaps.some((g) => !g.bridgeable)) blockers.push('worst-or-disturbed-gap');
  if (bestRun && bestRun.observedMinutes < need) blockers.push('run-too-short');

  let status;
  if (release) status = 'released';
  else if (qualified) status = 'qualified';
  else if (preAccepted) status = 'preaccepted';
  else if (!evidence.length) status = 'none';
  else if (evidence.every((s) => !s.acceptanceUsable && s.breaches.length > 0)) status = 'breached';
  else if (evidence.some((s) => s.acceptanceUsable)) status = 'insufficient';
  else status = 'conditional';

  let action;
  if (status === 'released') action = 'none';
  else if (status === 'qualified') action = 'issue-credential';
  else if (status === 'preaccepted') action = 'independent-only';
  else if (status === 'none') action = 'await-coverage';
  else action = 'retest-full-run'; // 有实值但暖机/温区/通道/空档/跨度任一不满足

  // 保留 vs 重新计时的现场结论。
  const worstGaps = gaps.filter((g) => !g.bridgeable);
  let retention = 'restart';
  const basis = [];
  if (status === 'qualified') {
    retention = 'retain';
    basis.push(`存在 ${bestRun.observedMinutes} 分钟在温区 [${config.bands.temperature.min},${config.bands.temperature.max}] 内的连续实值驻留，满足深度${depth}要求 ${need} 分钟`);
    if (gaps.some((g) => g.classification === 'missing-readings' || g.classification === 'missing-readings-adjudicated')) {
      basis.push('内部短断头≤allowGap 且无扰动，按缺少读数桥接，区间与来源保留');
    }
    if (lagBoundary) basis.push(`换位滞后边界已随记录保留（至 ${lagBoundary.horizon.latest}），作为出范围风险附注，不冲销本判据`);
  } else if (status === 'released') {
    retention = 'frozen';
    basis.push(`已办理（${release.kind === 'credential' ? `凭据 ${release.id}` : `带见证交接 ${release.eid.slice(0, 10)}`}），冻结当时区间与阵列，后续事件不回退`);
  } else {
    if (worstGaps.length) basis.push(`存在 ${worstGaps.map((g) => `${g.id}(${g.classification},${g.minutes}分钟)`).join('、')}：必须按最差空档重新计入，连续计时从新覆盖的暖机后重新开始`);
    if (blockers.includes('temperature-out-of-band')) basis.push('已有实值越过当前温区，旧暴露不能折算为合格驻留');
    if (blockers.includes('channel-not-enabled')) basis.push('深度当时未在 mount 启用配置内，扫描实值只构成条件范围');
    if (lagBoundary) basis.push(`阵列已离开本工位，深度${depth}滞后边界保留至 ${lagBoundary.horizon.latest}；旧层未完成的驻留不得跨换位沿用`);
    if (!basis.length) basis.push('尚无该深度的有效覆盖，需调入阵列并完成暖机+完整读数跨度');
  }

  return {
    orderId: order.id, orderLabel: order.label ?? order.id,
    orderPolicy: order.policy ?? null, acceptsSegmented: order.acceptsSegmented !== false,
    unit: unitId, rack, depth,
    requiredMinutes: need,
    status, action, blockers,
    evidence,
    runs: runs.map((r) => ({
      id: r.id, start: r.start, end: r.end, observedMinutes: r.observedMinutes,
      spanMinutes: r.spanMinutes, chains: r.chains, episodeIds: r.episodeIds,
      intervals: r.intervals,
      sampleEids: r.samples.map((s) => s.eid),
      gaps: r.gaps,
      splitGaps: r.splitGaps ?? [],
    })),
    bestRun: bestRun ? {
      id: bestRun.id, start: bestRun.start, end: bestRun.end,
      observedMinutes: bestRun.observedMinutes, spanMinutes: bestRun.spanMinutes,
      intervals: bestRun.intervals, chains: bestRun.chains, episodeIds: bestRun.episodeIds,
      sampleEids: bestRun.samples.map((s) => s.eid),
    } : null,
    allGaps: gaps,
    evidenceGaps,
    conditionalRanges: gaps.map((g) => ({ gapId: g.id, rack, depth, ...g.conditionalRange, classification: g.classification, causes: g.causes })),
    lagBoundary,
    release,
    retests: retestList,
    openRetests: openRetestList,
    retention,
    rationale: basis,
    asOf,
  };
}

/** 同深度多链重叠检测：用于识别“两个重叠顶部样本”。 */
export function findOverlaps(records) {
  const byKey = new Map();
  for (const r of records.filter((x) => x.kind === 'sample')) {
    const key = `${normalizeRack(r.rack)}#${Number(r.depth)}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }
  const overlaps = [];
  for (const [key, list] of byKey) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]; const b = list[j];
        const chainA = `${a.source}:${a.probe}`;
        const chainB = `${b.source}:${b.probe}`;
        const ov = overlapLength(num(a.from), num(a.to ?? a.from), num(b.from), num(b.to ?? b.from));
        if (ov > 0 && chainA !== chainB) {
          overlaps.push({
            key, rack: normalizeRack(a.rack), depth: Number(a.depth),
            a: { eid: a.eid, chain: chainA, from: num(a.from), to: num(a.to ?? a.from), lo: a.lo, hi: a.hi },
            b: { eid: b.eid, chain: chainB, from: num(b.from), to: num(b.to ?? b.from), lo: b.lo, hi: b.hi },
            overlapMinutes: round1(ov),
            rule: '同层多链重叠只互为印证；不得跨深度充当独立监测',
          });
        }
      }
    }
  }
  return overlaps.sort((x, y) => x.depth - y.depth || x.overlapMinutes - y.overlapMinutes);
}

export function evaluateLedger(records, config, opts = {}) {
  const asOf = opts.asOf ?? maxSimAt(records);
  const timeline = buildTimeline(records, config, asOf);
  const orders = resolveOrders(records, config);
  const released = resolveReleased(records);

  const requirements = [];
  for (const order of orders) {
    for (const unitId of order.units ?? []) {
      const rack = normalizeRack(
        order.rack ??
        config.units?.[unitId]?.rack ??
        records.filter((r) => r.kind === 'receipt' && r.unit === unitId).sort((a, b) => num(b.at) - num(a.at))[0]?.rack,
      );
      const depths = order.requiredDepths ?? config.units?.[unitId]?.depths ?? [0, 1, 2];
      for (const depth of depths) {
        requirements.push(evaluateRequirement({ order, unitId, rack, depth, records, config, timeline, asOf, released }));
      }
    }
  }

  const overlaps = findOverlaps(records);
  const conditionalIntervals = [
    ...timeline.disturbances.map((d) => ({ kind: d.kind, rack: d.rack, label: d.label, start: d.start, end: Number.isFinite(d.end) ? d.end : null })),
    ...requirements.flatMap((r) => r.conditionalRanges.filter((c) => c.classification !== 'missing-readings' && c.classification !== 'missing-readings-adjudicated')
      .map((c) => ({ kind: 'gap-uncertainty', rack: r.rack, depth: r.depth, gapId: c.gapId, classification: c.classification, label: `深度${r.depth} 空档 ${c.gapMinutes} 分钟：${c.classification}` }))),
  ];

  const counts = {
    requirements: requirements.length,
    qualified: requirements.filter((r) => r.status === 'qualified').length,
    released: requirements.filter((r) => r.status === 'released').length,
    preaccepted: requirements.filter((r) => r.status === 'preaccepted').length,
    pending: requirements.filter((r) => ['none', 'insufficient', 'breached', 'conditional'].includes(r.status)).length,
    retestOpen: requirements.reduce((n, r) => n + r.openRetests.filter((t) => t.status !== 'done').length, 0),
    gaps: requirements.reduce((n, r) => n + r.allGaps.length, 0),
    worstGaps: requirements.reduce((n, r) => n + r.allGaps.filter((g) => !g.bridgeable).length, 0),
    lagBoundaries: timeline.lagBoundaries.length,
    overlaps: overlaps.length,
  };

  return {
    asOf,
    configRevision: config.revision,
    band: config.bands.temperature,
    timeline,
    requirements,
    overlaps,
    conditionalIntervals,
    lagBoundaries: timeline.lagBoundaries,
    counts,
  };
}
