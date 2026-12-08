import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateLedger } from '../src/engine.mjs';
import { buildConfig } from '../src/domain.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const site = JSON.parse(await readFile(new URL('../fixtures/site.json', import.meta.url), 'utf8'));
const config = buildConfig(fixture, site);

let seq = 0;
function rec(kind, data = {}) {
  seq += 1;
  return { eid: `e${seq}`, seq, ts: new Date().toISOString(), kind, ...data };
}
const order = (over = {}) => rec('order', {
  id: 'O-T', label: '测试订单', units: ['U1'], rack: 'R1', requiredDepths: [1, 2],
  acceptsSegmented: true, ...over,
});
const mount = (over = {}) => rec('mount', { rack: 'R1', array: 'P3', depths: [1, 2], since: 0, at: 0, observed: true, ...over });
const sample = (over = {}) => rec('sample', {
  source: 'array', probe: 'P3', rack: 'R1', depth: 1, from: 4, to: 18, lo: 32, hi: 35, at: 18, ...over,
});
function evalWith(records, cfg = config, asOf) {
  return evaluateLedger([order(), ...records], cfg, { asOf: asOf ?? 30 });
}
function req(report, depth) {
  return report.requirements.find((r) => r.orderId === 'O-T' && r.unit === 'U1' && r.depth === depth);
}

test('暖机后的完整在区跨度满足深度要求即合格', () => {
  const report = evalWith([mount(), sample()]);
  const d1 = req(report, 1);
  assert.equal(d1.status, 'qualified');
  assert.equal(d1.bestRun.observedMinutes, 14);
  assert.equal(d1.retention, 'retain');
});

test('暖机段内的读数不能提供验收证据', () => {
  const report = evalWith([mount(), sample({ from: 0, to: 4, lo: 32, hi: 35, at: 4 })]);
  const d1 = req(report, 1);
  assert.notEqual(d1.status, 'qualified');
  assert.ok(d1.evidence[0].unusableReasons.includes('within-array-warmup'));
  assert.equal(d1.action, 'retest-full-run');
});

test('温区越界（lo<31）的实值段判 breach 且不计入驻留', () => {
  const report = evalWith([mount(), sample({ lo: 29, hi: 33.6 })]);
  const d1 = req(report, 1);
  assert.equal(d1.status, 'breached');
  assert.ok(d1.evidence[0].breaches.some((b) => b.side === 'low'));
  assert.equal(d1.bestRun, null);
});

test('两个重叠的顶层样本只在 D0 互证，不能冒充 D1/D2 独立监测', () => {
  const records = [
    rec('mount', { rack: 'R1', array: 'P3', depths: [0], since: 2, at: 2 }),
    rec('sample', { source: 'summary', probe: 'g1', rack: 'R1', depth: 0, from: 2, to: 6, lo: 31.5, hi: 35.1, at: 6 }),
    rec('sample', { source: 'array', probe: 'P3', rack: 'R1', depth: 0, from: 5, to: 10, lo: 32, hi: 35, at: 10 }),
  ];
  const report = evalWith(records);
  assert.equal(req(report, 1).status, 'none');
  assert.equal(req(report, 2).status, 'none');
  const overlap = report.overlaps.find((o) => o.depth === 0);
  assert.ok(overlap);
  assert.equal(overlap.a.chain !== overlap.b.chain, true);
  // 重叠只发生在 0 层
  assert.ok(report.overlaps.every((o) => o.depth === 0));
});

test('≤allowGap 的干净短断头桥接连续性，实得分钟按实值计', () => {
  const records = [
    mount({ depths: [2] }),
    sample({ depth: 2, from: 4, to: 12, lo: 32.4, hi: 35, at: 12 }),
    sample({ depth: 2, from: 14, to: 22, lo: 32.4, hi: 35, at: 22 }),
  ];
  const report = evalWith(records);
  const d2 = req(report, 2);
  assert.equal(d2.status, 'qualified');
  assert.equal(d2.bestRun.observedMinutes, 16);
  assert.equal(d2.allGaps[0].classification, 'missing-readings');
  assert.equal(d2.allGaps[0].bridgeable, true);
});

test('超过 allowGap 的空档按最差空档切断并要求重新计时', () => {
  const records = [
    mount({ depths: [2] }),
    sample({ depth: 2, from: 4, to: 12, at: 12 }),
    sample({ depth: 2, from: 17, to: 25, at: 25 }),
  ];
  const report = evalWith(records);
  const d2 = req(report, 2);
  assert.equal(d2.allGaps[0].classification, 'worst-gap');
  assert.equal(d2.allGaps[0].bridgeable, false);
  assert.notEqual(d2.status, 'qualified');
  assert.equal(d2.bestRun.observedMinutes, 8);
  assert.ok(d2.rationale.some((x) => x.includes('最差空档')));
});

test('短空档叠加开门扰动给出条件范围并保守切断', () => {
  const records = [
    mount({ depths: [2] }),
    rec('door', { drawer: 'r1', rack: 'R1', state: 'open', at: 12 }),
    sample({ depth: 2, from: 4, to: 12, at: 12 }),
    sample({ depth: 2, from: 14, to: 22, at: 22 }),
  ];
  const report = evalWith(records, config, 30);
  const d2 = req(report, 2);
  const gap = d2.allGaps.find((g) => g.start === 12 && g.end === 14);
  assert.equal(gap.classification, 'conditional-gap');
  assert.ok(gap.causes.some((c) => c.kind === 'door'));
  assert.equal(gap.conditionalRange.unverifiedMinutes, 2);
  assert.equal(gap.bridgeable, false);
  assert.equal(d2.bestRun.observedMinutes, 8);
});

test('空档可凭现场裁定改判为缺少读数并恢复桥接', () => {
  const gapId = 'GAP|R1|D2|12|14';
  const records = [
    mount({ depths: [2] }),
    rec('door', { drawer: 'r1', rack: 'R1', state: 'open', at: 12 }),
    sample({ depth: 2, from: 4, to: 12, at: 12 }),
    sample({ depth: 2, from: 14, to: 22, at: 22 }),
    rec('gap-resolution', { gapId, decision: 'missing-readings', reason: '门状态为测试瞬态，历史记录证明读数链路正常', by: 'center', at: 25 }),
  ];
  const report = evalWith(records);
  const d2 = req(report, 2);
  const gap = d2.allGaps.find((g) => g.id === gapId);
  assert.equal(gap.classification, 'missing-readings-adjudicated');
  assert.equal(d2.status, 'qualified');
});

test('阵列实际换位时保留旧层滞后边界，新工位测量不冲销旧暴露', () => {
  const records = [
    rec('mount', { rack: 'R1', array: 'P3', depths: [0], since: 2, at: 2, observed: true }),
    rec('mount', { rack: 'R2', array: 'P3', depths: [0, 2], since: 21, at: 21, observed: false }),
    rec('sample', { source: 'array', probe: 'P3', rack: 'R1', depth: 1, from: 11, to: 14, lo: 29, hi: 33.6, at: 15 }),
    rec('sample', { source: 'array', probe: 'P3', rack: 'R2', depth: 2, from: 25, to: 41, lo: 32, hi: 35, at: 41 }),
    rec('unmount', { rack: 'R2', array: 'P3', at: 41 }),
  ];
  const report = evaluateLedger([order({ rack: 'R1', requiredDepths: [1, 2] }),
    rec('order', { id: 'O-N', label: '新单', units: ['U2'], rack: 'R2', requiredDepths: [2] }),
    ...records], config, { asOf: 41 });
  const lbOld = report.lagBoundaries.find((l) => l.rack === 'R1' && l.depth === 1);
  assert.ok(lbOld);
  assert.deepEqual(lbOld.lagRange, [1, 3]);
  assert.equal(lbOld.horizon.latest, 24);
  assert.ok(lbOld.note.includes('不能冲销'));
  // 新工位 D2 独立合格；移出后其自身滞后边界也保留（最晚 41+5=46）
  const next = report.requirements.find((r) => r.orderId === 'O-N' && r.unit === 'U2' && r.depth === 2);
  assert.equal(next.status, 'qualified');
  const lbNewD2 = report.lagBoundaries.find((l) => l.rack === 'R2' && l.depth === 2);
  assert.ok(lbNewD2);
  assert.equal(lbNewD2.horizon.latest, 46);
});

test('已办理深度冻结：之后开门/扰动不把它退回待办', () => {
  const records = [
    rec('credential', { id: 'PK-X', orderId: 'O-T', unit: 'U1', at: 10, items: [{ unit: 'U1', depth: 1 }] }),
    rec('door', { drawer: 'r1', rack: 'R1', state: 'open', at: 99 }),
  ];
  const report = evalWith(records, config, 100);
  const d1 = req(report, 1);
  assert.equal(d1.status, 'released');
  assert.equal(d1.retention, 'frozen');
  assert.equal(d1.release.id, 'PK-X');
});

test('配置收紧后旧区间在当前配置下判越界（阈值变化触发重测的判定基础）', () => {
  const tight = buildConfig(fixture, { config: { revision: 'cfg-r2', bands: { temperature: { min: 32, max: 35 } } } });
  const records = [mount({ depths: [2] }), sample({ depth: 2, from: 4, to: 20, lo: 31.8, hi: 35.6, at: 20 })];
  const wide = evalWith(records, config);
  const narrow = evalWith(records, tight);
  assert.equal(req(wide, 2).status, 'qualified'); // 16 分钟？span 4..20=16，envelope 在 [31,36]
  assert.notEqual(req(narrow, 2).status, 'qualified');
  assert.ok(req(narrow, 2).evidence[0].breaches.length >= 2);
});
