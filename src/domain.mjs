// 领域基础工具与现场配置归一化。纯 Node 内置模块，无第三方依赖。
import { randomUUID } from 'node:crypto';

export const uid = (prefix = 'evt') => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

export const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export const round1 = (n) => Math.round(num(n) * 10) / 10;

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** 把 drawer/rack 的各种写法归一为工位号：r1 / R1 / rack-r1 -> R1。 */
export function normalizeRack(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim().toUpperCase();
  const compact = s.replace(/[\s_-]+/g, '');
  const m = compact.match(/^R?0*(\d+)$/);
  if (m) return `R${Number(m[1])}`;
  return s;
}

export function normalizeDepth(value) {
  const d = Number(value);
  return Number.isInteger(d) && d >= 0 ? d : null;
}

/**
 * 以 fixtures/station.json 的 parameters 为数值唯一来源，叠加业务侧 site.json
 * （订单、试件-工位映射、遮挡片、策略）。现场参数与业务配置分开，便于“下一次办理
 * 从新试件和现场配置开始”。
 */
export function buildConfig(fixture = {}, site = {}) {
  const p = fixture.parameters ?? {};
  const a = p.array ?? {};
  const cond = p.condition ?? {};
  const run = p.run ?? {};
  const lagSrc = p.depthLagMins ?? {};
  const sc = site.config ?? {};

  const derivedRunMinutes = {
    0: num(a.one, 1),
    1: num(a.lowerRun, 14),
    2: num(a.deepRun, 16),
  };
  const derivedLag = {
    0: Array.isArray(lagSrc[0]) ? lagSrc[0] : [0, 1],
    1: Array.isArray(lagSrc[1]) ? lagSrc[1] : [1, 3],
    2: Array.isArray(lagSrc[2]) ? lagSrc[2] : [2, 5],
  };

  const config = {
    revision: sc.revision ?? 'cfg-r1',
    bands: {
      temperature: {
        min: num(cond.warmLimit?.[0], 31),
        max: num(cond.warmLimit?.[1], 36),
        ...(sc.bands?.temperature ?? {}),
      },
      ...(sc.bands ? Object.fromEntries(Object.entries(sc.bands).filter(([k]) => k !== 'temperature')) : {}),
    },
    allowGap: num(sc.allowGap ?? cond.allowGap, 4),
    warmupMinutes: num(sc.warmupMinutes ?? a.warmup, 4),
    arrayWindowEnd: num(sc.arrayWindowEnd ?? a.windowEnd, 46),
    repositionMinutes: num(sc.repositionMinutes ?? run.reposition, 3),
    requestedAt: num(run.requestedAt, 18),
    pickupAt: num(run.pickupAt, 43),
    nextDelayAllowed: num(run.nextDelayAllowed, 15),
    nextCutoff: num(p.next?.cutoff, 51),
    topRunMinutes: num(a.one, 1),
    runMinutes: { ...derivedRunMinutes, ...(sc.runMinutes ?? {}) },
    lag: { ...derivedLag, ...(sc.lag ?? {}) },
    arrayId: sc.arrayId ?? 'P3',
    arrayDevice: sc.arrayDevice ?? 'array',
    rackTagDevice: sc.rackTagDevice ?? 'rack-tag',
    handoffDevice: sc.handoffDevice ?? 'handoff',
    summaryDevice: sc.summaryDevice ?? 'summary',
  };

  return {
    ...config,
    orders: Array.isArray(site.orders) ? site.orders : [],
    units: site.units ?? p.present ?? {},
    drawerMap: site.drawerMap ?? {},
    occlusion: Array.isArray(site.occlusion) ? site.occlusion : [],
    policy: site.policy ?? 'next-priority',
  };
}

/** 阈值/占位等配置变更：深合并后产生新修订号。 */
export function mergeConfig(base, patch = {}, revision) {
  const next = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        next[key] && typeof next[key] === 'object' && !Array.isArray(next[key])) {
      next[key] = { ...next[key], ...value };
    } else {
      next[key] = value;
    }
  }
  next.revision = revision ?? `cfg-r${Date.now()}`;
  return next;
}

export function depthLabel(d) {
  return d === 0 ? '顶层(0)' : `深层(${d})`;
}
