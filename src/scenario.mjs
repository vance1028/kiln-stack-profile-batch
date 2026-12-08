// 端到端现场脚本：在进程内启动台架替身（真实 TCP/UDP 回环）+ 服务 + 验收端，
// 按题目叙事跑完两幕并做不变量断言。tools/scenario.mjs 与 test/scenario.test.mjs 共用。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { start } from '../tools/bench.mjs';
import { DeviceBus, ControlClient } from './bus.mjs';
import { LedgerStore } from './store.mjs';
import { KilnService } from './service.mjs';
import { startHttp } from './http.mjs';
import { buildConfig } from './domain.mjs';

const WORKSPACE = join(import.meta.dirname, '..');
const FX1 = join(WORKSPACE, 'fixtures', 'station.json');
const SITE1 = join(WORKSPACE, 'fixtures', 'site.json');
const FX2 = join(WORKSPACE, 'fixtures', 'station-new.json');
const SITE2 = join(WORKSPACE, 'fixtures', 'site-new.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function collector(logger) {
  const checks = [];
  return {
    checks,
    check(name, ok, detail = null) {
      checks.push({ name, ok: Boolean(ok), detail });
      logger?.(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
      return Boolean(ok);
    },
  };
}

async function startLab({ fixturePath, sitePath, baseDir, tag, acceptance = true, logger }) {
  const fixture = await loadJson(fixturePath);
  const site = sitePath ? await loadJson(sitePath) : {};
  const config = buildConfig(fixture, site);
  const bench = await start(fixture);

  const wsStore = new LedgerStore(join(baseDir, `${tag}-workshop`));
  const ws = new KilnService({ store: wsStore, config, logger: (m) => logger?.(m) });
  const bus = new DeviceBus(bench.addresses.devices, fixture.devices, {});
  ws.attachBus(bus);
  await bus.start();
  await bus.waitReady(6000);
  const wsHttp = await startHttp(ws, { port: 0, role: 'workshop' });

  let ac = null;
  let acHttp = null;
  let acDir = null;
  if (acceptance) {
    acDir = join(baseDir, `${tag}-acceptance`);
    const acStore = new LedgerStore(acDir);
    ac = new KilnService({ store: acStore, config: structuredClone(config) });
    acHttp = await startHttp(ac, { port: 0, role: 'acceptance' });
  }

  const control = await new ControlClient(bench.addresses.controller).connect();

  const lab = {
    fixture, config, bench, ws, bus, wsHttp, ac, acHttp, acDir, control, tag,
    async advance(to) {
      const reply = await control.call({ op: 'advance', to });
      // 推进本身（即使没有新事件）也更新业务时钟；事件推送随后异步入库，留一个排空窗口。
      ws.simNow = Math.max(ws.simNow, Number(reply?.at ?? to));
      await sleep(120);
      await ws.waitUntil((s) => s.simNow >= to, { timeout: 3000 });
      return this;
    },
    async inject(id, kind, body, wait) {
      await control.call({ op: 'inject', id, kind, body });
      if (wait) await ws.waitUntil(wait, { timeout: 6000 });
      await sleep(20);
      return this;
    },
    async syncToAcceptance() {
      if (!acHttp) return null;
      const res = await fetch(`http://127.0.0.1:${acHttp.port}/api/sync/push`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: ws.store.records }),
      });
      return res.json();
    },
    async close() {
      control.close();
      await bus.stop();
      await wsHttp.close();
      if (acHttp) await acHttp.close();
      await bench.close();
    },
  };
  return lab;
}

async function runAct1(c, logger, baseDir) {
  logger?.('\n=== 第一幕：既有订单分段交付 + 阵列归属的两种策略（station.json）===');
  const lab = await startLab({ fixturePath: FX1, sitePath: SITE1, baseDir, tag: 'act1', logger });
  const act = { title: '第一幕：两排既有试件与阵列调度', beats: [], credentials: [], planComparison: null };
  const note = (m) => { act.beats.push(m); logger?.(`  · ${m}`); };

  try {
    await lab.advance(18);
    const r18 = lab.ws.report({ asOf: 18 });

    c.check('t2 置架/t6 顶层概览/t9 开门/t15 深读/t17 交接全部入库',
      ['mount', 'sample', 'door', 'handoff'].every((k) => lab.ws.store.listByKind(k).length > 0));

    const oldD0 = r18.requirements.find((r) => r.orderId === 'O-OLD' && r.unit === 'A3' && r.depth === 0);
    c.check('A3 顶层 D0 已被带见证交接办理（released 冻结）',
      oldD0?.status === 'released' && oldD0.release?.kind === 'handoff' && oldD0.release.by === 'shift-a',
      oldD0?.release);

    const g1 = oldD0.evidence.find((e) => e.probe === 'g1');
    c.check('g1 对 R1/D0 的 [2,6] 区间 31.5–35.1 落在 [31,36]',
      g1?.inBand && g1.from === 2 && g1.to === 6 && g1.lo === 31.5 && g1.hi === 35.1, g1);

    const doorR1 = r18.timeline.doors.find((d) => d.rack === 'R1');
    c.check('t9 R1 开门未关闭形成扰动区间', doorR1?.stillOpen && doorR1.start === 9, doorR1);

    const oldD1 = r18.requirements.find((r) => r.orderId === 'O-OLD' && r.unit === 'A3' && r.depth === 1);
    const p3d1 = oldD1.evidence.find((e) => e.probe === 'P3');
    c.check('P3 在 R1/D1 的 [11,14] 实值 29.0–33.6 被判定越下限且深度通道未启用',
      p3d1 && !p3d1.inBand && p3d1.breaches.some((b) => b.side === 'low' && b.value === 29) &&
      p3d1.unusableReasons.includes('depth-not-enabled-by-placement'), p3d1);
    c.check('旧组 D1 不能凭该扫描闭合（breached，需重新补测）', oldD1.status === 'breached', oldD1.status);

    const oldD2 = r18.requirements.find((r) => r.orderId === 'O-OLD' && r.unit === 'A3' && r.depth === 2);
    c.check('旧组 D2 当时无任何实值（none）', oldD2.status === 'none' && oldD2.evidence.length === 0);
    c.check('决策时刻 t18 阵列尚未换位：R1 旧 episode 仍开放，滞后边界待实际换位后保留',
      !r18.lagBoundaries.some((l) => l.rack === 'R1'), r18.lagBoundaries.map((l) => l.id));

    // 两种优先级策略的时间账。
    const planNext = lab.ws.plan({ policy: 'next-priority', at: 18 });
    const planOld = lab.ws.plan({ policy: 'old-priority', at: 18 });
    act.planComparison = {
      nextPriority: planNext.options['next-priority'].map((t) => ({ kind: t.kind, orderId: t.orderId, rack: t.rack, placementAt: t.placementAt, warmupEnd: t.warmupEnd, readingEnd: t.readingEnd, slackPickup: t.slackPickup, feasible: t.feasible, earliestAfterPrevious: t.earliestAfterPrevious ?? null })),
      oldPriority: planOld.options['old-priority'].map((t) => ({ kind: t.kind, orderId: t.orderId, rack: t.rack, placementAt: t.placementAt, warmupEnd: t.warmupEnd, readingEnd: t.readingEnd, slackPickup: t.slackPickup, feasible: t.feasible, earliestAfterPrevious: t.earliestAfterPrevious ?? null })),
      explanation: planNext.explanation,
    };
    const nFirst = planNext.chosen;
    c.check('下一单优先：18+摆放3=21 置架，暖机至25，D2 读数16分至41，赶在下架43前（余2）',
      nFirst?.orderId === 'O-NEXT' && nFirst.toRack === 'R2' && nFirst.placementAt === 21 &&
      nFirst.warmupEnd === 25 && nFirst.readingEnd === 41 && nFirst.slackPickup === 2 && nFirst.feasible, nFirst);
    const nSecond = planNext.options['next-priority'].find((t) => t.kind === 'old');
    c.check('下一单优先时旧组余段若等阵列折返，最早 64 分才能读完，窗口46已关 → 只能等新覆盖',
      nSecond?.earliestAfterPrevious === 64 && !nSecond.feasible, nSecond);
    const oFirst = planOld.chosen;
    c.check('旧组优先：同架重摆内层通道同样 21 置架/25 暖机/41 读完 [1,2]',
      oFirst?.orderId === 'O-OLD' && oFirst.placementAt === 21 && oFirst.warmupEnd === 25 && oFirst.readingEnd === 41 && oFirst.feasible, oFirst);
    const oSecond = planOld.options['old-priority'].find((t) => t.kind === 'next');
    c.check('旧组优先时新单 D2 最早 64，错过下架43/截止51 → 新单只能办 D0 独立实物验收',
      oSecond?.earliestAfterPrevious === 64 && !oSecond.feasible && oSecond.pickupAt === 43 && oSecond.cutoff === 51, oSecond);
    note('策略比较完成：现场已记录的 t21 R2 置架对应“下一单优先”路径。');

    // 旧组分段凭据：只领已确证的 A3/D0，并自动关联 t17 带见证扫码。
    const pkOld = await lab.ws.issueCredential({
      orderId: 'O-OLD', unit: 'A3', depths: [0], at: 18,
      note: '旧组可接受分段交：本段仅 A3 顶层 D0；D1/D2 保留滞后边界并开补测任务',
    });
    act.credentials.push(pkOld.id);
    c.check('旧组分段凭据签发且自动关联 shift-a 见证扫码',
      pkOld.status === 'scanned' && pkOld.scans[0]?.channel === 'handoff-device' && pkOld.scans[0]?.by === 'shift-a',
      pkOld.scans);
    c.check('旧组 D1/D2 补测任务已开且保持开放',
      lab.ws.listRetests().filter((r) => r.unit === 'A3' && r.status !== 'done').length >= 2,
      lab.ws.listRetests().map((r) => `${r.id}:${r.status}`));

    // 实际安排阵列：服务向 array / rack-tag 发真实请求并等 received 回执。
    const assigned = await lab.ws.assign({ policy: 'next-priority', at: 18 });
    const asg = assigned.assignment;
    c.check('阵列分配记录含完整时间账与挂载深度 [0,2]',
      asg.status === 'sent' && asg.placementAt === 21 && asg.readingEnd === 41 &&
      JSON.stringify(asg.mountDepths) === '[0,2]', asg);
    const reqsView = await lab.control.call({ op: 'requests' });
    const wireOps = reqsView.requests.map((r) => `${r.device}:${r.command.op}`);
    c.check('真实设备请求到达台架（array=array-assignment, rack-tag=placement-intent）',
      wireOps.includes('array:array-assignment') && wireOps.includes('rack-tag:placement-intent'), wireOps);
    const reqRecords = lab.ws.store.listByKind('device-request').filter((r) => r.id?.startsWith(asg.id));
    c.check('两条设备请求均收到 received 回执', reqRecords.filter((r) => r.status === 'acked').length === 2,
      reqRecords.map((r) => `${r.id}:${r.status}`));

    // 物理世界执行：t21 rack-tag 推送 R2 置架（fixture 既有事件），计划闭合。
    await lab.advance(21);
    await lab.ws.waitUntil((s) => s.getAssignment(asg.id)?.status === 'executed', { timeout: 5000 });
    const asgDone = lab.ws.getAssignment(asg.id);
    c.check('t21 真实 mount 与计划闭合（R2/P3/[0,2]/since21）',
      asgDone.status === 'executed' && asgDone.actual?.since === 21 && asgDone.actual?.rack === 'R2' &&
      JSON.stringify(asgDone.actual?.depths) === '[0,2]', asgDone.actual);

    const r21 = lab.ws.report({ asOf: 21 });
    const lbR1D1 = r21.lagBoundaries.find((l) => l.rack === 'R1' && l.depth === 1);
    c.check('实际换位后保留 R1/D1 滞后边界 [1,3]，最晚边界 24（21+3），新层测温不冲销',
      lbR1D1?.lagRange?.[0] === 1 && lbR1D1.lagRange?.[1] === 3 && lbR1D1.horizon.latest === 24, lbR1D1);
    c.check('R1/D0 的滞后边界也随 episode 结束保留（最晚 22）',
      r21.lagBoundaries.some((l) => l.rack === 'R1' && l.depth === 0 && l.horizon.latest === 22));

    await lab.advance(28); // g2 顶层概览 [22,28]
    await lab.ws.waitUntil((s) => s.store.records.some((r) => r.kind === 'sample' && r.probe === 'g2'), { timeout: 4000 });

    // 暖机后实际读数：R2/D2 连续 16 分钟（两段相接），R2/D0 阵列重叠样本。
    await lab.advance(41);
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R2', depth: 2, from: 25, to: 33, lo: 32.1, hi: 35.4 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.rack === 'R2' && r.depth === 2 && r.to === 33));
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R2', depth: 2, from: 33, to: 41, lo: 31.8, hi: 35.9 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.rack === 'R2' && r.depth === 2 && r.to === 41));
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R2', depth: 0, from: 25, to: 31, lo: 31.6, hi: 35.2 });

    const r41 = lab.ws.report({ asOf: 41 });
    const nextD2 = r41.requirements.find((r) => r.orderId === 'O-NEXT' && r.unit === 'B7' && r.depth === 2);
    c.check('B7/D2 经 P3 暖机后 16 分钟在区实值判定合格',
      nextD2.status === 'qualified' && nextD2.bestRun.observedMinutes === 16 &&
      nextD2.bestRun.chains.includes('array:P3'), nextD2.status);
    const nextD0 = r41.requirements.find((r) => r.orderId === 'O-NEXT' && r.unit === 'B7' && r.depth === 0);
    c.check('B7/D0 由 g2 独立链 + P3 重叠链共同覆盖且只计 0 层',
      nextD0.status === 'qualified' && nextD0.bestRun.chains.includes('summary:g2') && nextD0.bestRun.chains.includes('array:P3'),
      nextD0.bestRun?.chains);
    c.check('检测到 R2/D0 同层双链重叠（不得跨层冒充）',
      r41.overlaps.some((o) => o.rack === 'R2' && o.depth === 0 && o.a.chain !== o.b.chain), r41.overlaps);
    c.check('没有任何 R2/D2 的重叠顶层伪造', r41.overlaps.every((o) => !(o.depth !== 0 && (o.a.depth === 0 || o.b.depth === 0))));

    // 真实移出与截止时钟。
    await lab.advance(46);
    await lab.inject('rack-tag', 'unmount', { rack: 'R2', array: 'P3', at: 46 });
    await lab.advance(51);

    const pkNext = await lab.ws.issueCredential({
      orderId: 'O-NEXT', unit: 'B7', depths: [0, 2], at: 51,
      note: '下一单整架独立核定：D0 独立固定探针 g2，D2 阵列 P3 完整深读；R1 旧组余段不在本凭据',
    });
    act.credentials.push(pkNext.id);
    c.check('下一单凭据覆盖恰好 [0,2] 两个深度且 D2 带完整区间',
      JSON.stringify(pkNext.items.map((i) => i.depth)) === '[0,2]' &&
      pkNext.items.find((i) => i.depth === 2).qualifiedMinutes === 16,
      pkNext.items.map((i) => ({ d: i.depth, q: i.qualifiedMinutes })));
    c.check('凭据不含旧组 A3 任何深度（两份订单没有被同时写成完成）',
      !pkNext.items.some((i) => i.unit === 'A3'));

    // 领用方通过 handoff 扫码枪替身实际扫码。
    await lab.inject('handoff', 'handoff', {
      unit: 'B7', range: [0, 2], who: '陈立（领用方）', stage: 'scanned', witness: true,
      credentialId: pkNext.id, scanAt: 51, scanner: 'HANDOFF-P9',
    }, (s) => s.getCredential(pkNext.id)?.scans.some((x) => x.channel === 'handoff-device' && x.scanner === 'HANDOFF-P9'));
    const pkNextScanned = lab.ws.getCredential(pkNext.id);
    c.check('领用方扫码经 handoff 二进制设备真实入库并关联凭据',
      pkNextScanned.status === 'scanned' && pkNextScanned.scans.some((x) => x.by === '陈立（领用方）' && x.refEid),
      pkNextScanned.scans);

    // 同步到验收端并独立复核。
    const sync1 = await lab.syncToAcceptance();
    c.check('车间→验收台账同步按 eid 幂等推送', sync1?.ok !== false && sync1.data?.merged >= 0, sync1);
    const verify = await fetch(`http://127.0.0.1:${lab.acHttp.port}/api/credentials/${encodeURIComponent(pkNext.id)}/verify`).then((r) => r.json());
    c.check('验收端独立复核 B7 凭据全部检查通过（含扫码）', verify.data?.ok === true, verify.data?.checks);
    const verifyOld = await fetch(`http://127.0.0.1:${lab.acHttp.port}/api/credentials/${encodeURIComponent(pkOld.id)}/verify`).then((r) => r.json());
    c.check('验收端复核旧组分段凭据通过', verifyOld.data?.ok === true, verifyOld.data?.checks);

    act.finalReport = lab.ws.report({ asOf: 51 });
    act.summary = {
      oldCredential: pkOld.id, nextCredential: pkNext.id,
      oldOpenRetests: lab.ws.listRetests().filter((r) => r.unit === 'A3' && r.status !== 'done').map((r) => r.id),
      wsSeq: lab.ws.store.seq,
    };
    return act;
  } finally {
    await lab.close();
  }
}

async function runAct2(c, logger, baseDir) {
  logger?.('\n=== 第二幕：下一次办理——新试件 C1、新配置、阈值变更补测、开门空档重计、新凭据扫码 ===');
  const lab = await startLab({ fixturePath: FX2, sitePath: SITE2, baseDir, tag: 'act2', logger });
  const act = { title: '第二幕：新批次 C1 全流程', beats: [], credential: null, traceChecks: [] };
  const note = (m) => { act.beats.push(m); logger?.(`  · ${m}`); };

  try {
    await lab.advance(10);
    const rep10 = lab.ws.report({ asOf: 10 });

    const receipt = lab.ws.getReceipt('C1');
    c.check('中心+各站确认的新试件来件 C1 可按编号找回',
      receipt?.unit === 'C1' && receipt.ref === 'IN-C1-20261208-01' &&
      receipt.centerConfirmed === true && receipt.stationConfirmed === true, receipt);

    c.check('合成遮挡片 OC3 在位并覆盖 R3 深度[1,2]',
      rep10.timeline.sheets.some((s) => s.id === 'OC3' && s.rack === 'R3' && JSON.stringify(s.depths) === '[1,2]' && s.stillPlaced),
      rep10.timeline.sheets);
    const c1d0 = rep10.requirements.find((r) => r.unit === 'C1' && r.depth === 0);
    c.check('新批次 D0 由 g3 [0,4] 实值先行通过', c1d0.status === 'qualified' && c1d0.bestRun.observedMinutes === 4, c1d0.status);
    const c1d1early = rep10.requirements.find((r) => r.unit === 'C1' && r.depth === 1);
    c.check('t10 扫描针 D1 实值 30.2–33.8 叠加开门且通道未启用 → 条件/越界，不闭合',
      c1d1early.status === 'breached' && c1d1early.evidence[0]?.breaches.some((b) => b.value === 30.2), c1d1early.status);

    // 12 分决策并实际安排阵列（同架重摆启用 [0,1,2]，3 分摆放 → 15 置架）。
    const plan2 = lab.ws.plan({ at: 12 });
    c.check('新批次计划时间账：12+3=15 置架，暖机至19，最深16分至35',
      plan2.chosen?.placementAt === 15 && plan2.chosen.warmupEnd === 19 && plan2.chosen.readingEnd === 35, plan2.chosen);
    const asg2 = await lab.ws.assign({ at: 12 });
    c.check('新批次阵列安排已下发并回执', asg2.assignment.status === 'sent', asg2.assignment.status);

    await lab.advance(15);
    await lab.inject('rack-tag', 'mount', { rack: 'R3', array: 'P3', depths: [0, 1, 2], since: 15, observed: false },
      (s) => s.getAssignment(asg2.assignment.id)?.status === 'executed');
    c.check('t15 占位变化（启用内层通道）真实 mount 闭合计划',
      lab.ws.getAssignment(asg2.assignment.id).actual?.since === 15);

    await lab.advance(16);
    await lab.inject('rack-tag', 'door', { drawer: 'r3', state: 'closed', at: 16 });

    // 暖机后首轮完整读数：D1 14 分；D2 两段共 16 个实值分钟，中间 2 分干净短断头。
    await lab.advance(19);
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 1, from: 19, to: 33, lo: 32.2, hi: 34.6 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.depth === 1 && r.to === 33));
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 19, to: 27, lo: 32.4, hi: 35.2 });
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 29, to: 37, lo: 31.8, hi: 35.6 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.depth === 2 && r.to === 37));
    const rep37 = lab.ws.report({ asOf: 37 });
    const d2first = rep37.requirements.find((r) => r.unit === 'C1' && r.depth === 2);
    const cleanGap = d2first.allGaps.find((g) => g.start === 27 && g.end === 29);
    c.check('D2 首轮 [27,29] 两分钟无扰动断头判为 missing-readings 并桥接，实得16分',
      d2first.status === 'qualified' && d2first.bestRun.observedMinutes === 16 &&
      cleanGap?.classification === 'missing-readings', { status: d2first.status, gap: cleanGap?.classification });

    // 阈值收紧 [31,36] → [32,35]：旧 D2 区间越界，自动开补测。
    const cfgRec = lab.ws.updateConfig({ bands: { temperature: { min: 32, max: 35 } } },
      { at: 38, reason: '验收端根据新现场资料收紧干燥温区' });
    c.check('配置产生新修订 cfg-r2 且台账保留旧修订', cfgRec.revision === 'cfg-r2' && lab.ws.store.listByKind('config').length === 2);
    const rtD2 = lab.ws.listRetests().find((r) => r.unit === 'C1' && r.depth === 2 && r.id.startsWith('RT-') && r.configRevision === 'cfg-r2');
    c.check('阈值变化后自动开出 C1/D2 补测任务（threshold-band）',
      !!rtD2 && rtD2.reasonCode === 'threshold-band' && rtD2.status === 'open', rtD2);
    const d1AfterThreshold = lab.ws.report({ asOf: 38 }).requirements.find((r) => r.unit === 'C1' && r.depth === 1);
    c.check('D1 区间 [32.2,34.6] 在新阈值下仍合格，无需补测', d1AfterThreshold.status === 'qualified', d1AfterThreshold.status);

    // 第一次补测安排 + 开门扰动：[46,50] 空档叠门，切断连续计时。
    const arrA = await lab.ws.arrangeRetest({ retestId: rtD2.id, at: 39 });
    c.check('补测安排（第1次）下发阵列设备并记录', arrA.assignment.status === 'sent' && arrA.assignment.phase === 'retest');
    await lab.advance(40);
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 40, to: 46, lo: 32.5, hi: 34.7 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.depth === 2 && r.to === 46));
    await lab.advance(46);
    await lab.inject('rack-tag', 'door', { drawer: 'r3', state: 'open', at: 46 });
    await lab.advance(50);
    await lab.inject('rack-tag', 'door', { drawer: 'r3', state: 'closed', at: 50 });
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 50, to: 56, lo: 32.3, hi: 34.8 },
      (s) => s.store.records.some((r) => r.kind === 'sample' && r.depth === 2 && r.to === 56));
    const repDoor = lab.ws.report({ asOf: 56 });
    const d2door = repDoor.requirements.find((r) => r.unit === 'C1' && r.depth === 2);
    const doorGap = d2door.allGaps.find((g) => g.start === 46 && g.end === 50);
    c.check('[46,50] 空档叠加开门 → conditional-gap（保守按最差切断，给条件范围）',
      doorGap?.classification === 'conditional-gap' && doorGap.causes.some((x) => x.kind === 'door') &&
      doorGap.conditionalRange?.unverifiedMinutes === 4, doorGap);
    c.check('开门切断后两段各6分钟均不足16 → 必须重新计时',
      d2door.status === 'insufficient' && d2door.bestRun.observedMinutes === 6,
      { status: d2door.status, best: d2door.bestRun?.observedMinutes });

    // 第二次补测：关门后的干净完整跨度。
    const arrB = await lab.ws.arrangeRetest({ retestId: rtD2.id, at: 58 });
    c.check('补测安排（第2次，重新计时）生成新的阵列行程', arrB.assignment.id !== arrA.assignment.id);
    await lab.advance(74);
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 58, to: 66, lo: 32.4, hi: 34.9 });
    await lab.inject('array', 'sample', { probe: 'P3', rack: 'R3', depth: 2, from: 66, to: 74, lo: 32.1, hi: 34.8 },
      (s) => {
        const r = s.report({ asOf: 74 }).requirements.find((x) => x.unit === 'C1' && x.depth === 2);
        return r.status === 'qualified';
      });
    const rtDone = lab.ws.listRetests().find((r) => r.id === rtD2.id);
    c.check('干净补测满16分后补测任务闭环 done', rtDone.status === 'done', rtDone.status);

    // 真实移出记录。
    await lab.advance(75);
    await lab.inject('rack-tag', 'unmount', { rack: 'R3', array: 'P3', at: 75 });
    const lbD2 = lab.ws.report({ asOf: 76 }).lagBoundaries.find((l) => l.rack === 'R3' && l.depth === 2);
    c.check('R3/D2 移出后滞后边界保留 [2,5] → 最晚边界 80，不被新记录抹掉',
      lbD2?.horizon.latest === 80 && lbD2.endReason === 'removed', lbD2);

    // 验收端先同步一次，然后失联。
    await lab.syncToAcceptance();
    await lab.acHttp.close();
    lab.acHttp = null;
    note('验收端已停止（模拟一端失联）；车间端继续完成凭据与扫码。');

    const pkNew = await lab.ws.issueCredential({
      orderId: 'O-NEW', unit: 'C1', depths: [0, 1, 2], at: 76,
      note: '新领取凭据：同一凭据追溯实际深度/温区范围/间歇/阈值补测/开门重计/置架移出',
    });
    act.credential = pkNew.id;
    c.check('新凭据 PK 签发且包含 C1 的 [0,1,2] 三个深度',
      /^PK-\d{8}-\d{3}$/.test(pkNew.id) && JSON.stringify(pkNew.items.map((i) => i.depth)) === '[0,1,2]', pkNew.id);
    const d2item = pkNew.items.find((i) => i.depth === 2);
    c.check('凭据 D2 归档了首轮越界、干净短断头、开门空档、两次补测与最终16分',
      d2item.gaps.some((g) => g.classification === 'conditional-gap') &&
      d2item.evidenceGaps.some((g) => g.start === 27 && g.end === 29 && g.classification === 'missing-readings') &&
      d2item.retestIds.includes(rtD2.id) &&
      d2item.ranges.some((r) => r.from === 29 && r.to === 37 && !r.usable) &&
      d2item.qualifiedMinutes >= 16,
      { gaps: d2item.gaps.map((g) => g.classification), evidenceGaps: d2item.evidenceGaps.map((g) => `${g.start}-${g.end}:${g.classification}`), retests: d2item.retestIds, q: d2item.qualifiedMinutes });

    // 领用方实际扫码（handoff 二进制扫码枪替身），此时验收端离线。
    await lab.advance(77);
    await lab.inject('handoff', 'handoff', {
      unit: 'C1', range: [0, 1, 2], who: '周敏（领用方）', stage: 'scanned', witness: true,
      credentialId: pkNew.id, scanAt: 77, scanner: 'SCAN-H9',
    }, (s) => s.getCredential(pkNew.id)?.scans.some((x) => x.scanner === 'SCAN-H9'));
    const scanned = lab.ws.getCredential(pkNew.id);
    c.check('领用方周敏经扫码枪实际扫码确认（验收端离线期间由车间记录）',
      scanned.status === 'scanned' && scanned.scans.some((x) => x.by === '周敏（领用方）' && x.channel === 'handoff-device'),
      scanned.scans);

    // 验收端用同一数据目录重启：台账回放 + 补同步 + 独立复核。
    const acRestart = new KilnService({ store: new LedgerStore(lab.acDir), config: structuredClone(lab.config) });
    const acHttp2 = await startHttp(acRestart, { port: 0, role: 'acceptance' });
    const pushRes = await fetch(`http://127.0.0.1:${acHttp2.port}/api/sync/push`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: lab.ws.store.records }),
    }).then((r) => r.json());
    c.check('验收端重启后从 ledger.jsonl 恢复并补同步扫码/移出', pushRes.ok === true);
    const verify2 = await fetch(`http://127.0.0.1:${acHttp2.port}/api/credentials/${encodeURIComponent(pkNew.id)}/verify`).then((r) => r.json());
    act.traceChecks = verify2.data?.checks ?? [];
    c.check('重启后的验收端独立复核新凭据全部通过（深度一致/跨度/空档/重测/扫码）',
      verify2.data?.ok === true && verify2.data.checks.every((x) => x.ok), verify2.data?.checks);

    const trace = await fetch(`http://127.0.0.1:${lab.wsHttp.port}/api/credentials/${encodeURIComponent(pkNew.id)}`).then((r) => r.json());
    const t = trace.data.trace;
    c.check('同一凭据可追到实际读数的 device/boot/position 溯源',
      t.items.every((it) => it.actualReadings.length > 0 && it.actualReadings.every((r) => r.provenance?.device)),
      t.items.map((i) => ({ d: i.depth, n: i.actualReadings.length })));
    c.check('追溯链含真实置架与移出记录',
      t.items.some((it) => it.placements.some((p) => p.since === 15)) &&
      t.items.some((it) => it.removals.some((u) => u.at === 75)),
      { placements: t.items.map((i) => i.placements.length), removals: t.items.map((i) => i.removals) });

    act.trace = {
      credentialId: pkNew.id,
      scannedBy: scanned.scans.map((s) => ({ by: s.by, channel: s.channel, at: s.at, scanner: s.scanner })),
      items: pkNew.items.map((i) => ({
        depth: i.depth, status: i.status, required: i.requiredMinutes, qualified: i.qualifiedMinutes,
        ranges: i.ranges.map((r) => `[${r.from},${r.to}] ${r.lo}~${r.hi}${r.usable ? '' : '(不计入)'}`),
        gaps: i.gaps.map((g) => `[${g.start},${g.end}] ${g.classification}`),
        retests: i.retestIds,
      })),
      lagBoundaries: t.lagBoundaries.map((l) => ({ rack: l.rack, depth: l.depth, range: l.lagRange, latest: l.horizon.latest })),
    };

    await acHttp2.close();
    return act;
  } finally {
    await lab.close();
  }
}

export async function runScenario(options = {}) {
  const baseDir = options.baseDir ?? mkdtempSync(join(tmpdir(), 'kiln-scenario-'));
  const logger = options.logger ?? console.log;
  const c = collector(logger);
  const started = Date.now();
  let act1 = null;
  let act2 = null;
  let fatal = null;
  try {
    act1 = await runAct1(c, logger, baseDir);
  } catch (err) {
    fatal = { act: 1, error: String(err?.stack ?? err) };
    logger?.(`第一幕执行异常: ${fatal.error}`);
  }
  try {
    act2 = await runAct2(c, logger, baseDir);
  } catch (err) {
    fatal = { act: 2, error: String(err?.stack ?? err) };
    logger?.(`第二幕执行异常: ${fatal.error}`);
  }
  const ok = !fatal && c.checks.every((x) => x.ok);
  const result = {
    ok, fatal, baseDir, elapsedMs: Date.now() - started,
    checks: c.checks, act1, act2,
  };
  if (options.writeReport) {
    try { writeFileSync(join(baseDir, 'report.json'), JSON.stringify(result, null, 2)); } catch { /* 报告写入失败不影响结论 */ }
  }
  return result;
}
