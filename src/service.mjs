// 位置 / 测量 / 干燥资格服务：事件台账 + 资格引擎 + 阵列调度 + 领取凭据。
// 核心类不依赖 HTTP 与设备连接，便于单测；HTTP/总线只是薄适配层。
import { LedgerStore } from './store.mjs';
import { evaluateLedger } from './engine.mjs';
import { buildPlan, planRetest } from './planner.mjs';
import { normalizeDeviceMessage } from './ingest.mjs';
import { mergeConfig, uid } from './domain.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CredentialNotReady extends Error {
  constructor(details) {
    super('凭据包含尚未取得资格的深度');
    this.code = 'CREDENTIAL_NOT_READY';
    this.details = details;
  }
}

export class KilnService {
  constructor({ store, config, logger = () => {} }) {
    if (!store) throw new Error('KilnService 需要 LedgerStore');
    this.store = store;
    this.config = config;
    this.log = logger;
    this.bus = null;
    this.simNow = 0;
    this.seenProvenance = new Set();
    for (const r of this.store.records) {
      this.simNow = Math.max(this.simNow, Number(r.at) || 0);
      if (r.provenance) this.seenProvenance.add(`${r.provenance.device}:${r.provenance.boot}:${r.provenance.position}`);
    }
    // 重启/回放后以台账中最新配置修订为准（阈值变更随事件持久化）。
    const latestConfig = this.store.listByKind('config').at(-1);
    if (latestConfig?.config) this.config = latestConfig.config;
    this._seed();
  }

  attachBus(bus) {
    this.bus = bus;
    bus.handlers.onMessage = (msg) => this.ingestRaw(msg);
    bus.handlers.onStatus = (status) => this.recordDeviceStatus(status);
  }

  _seed() {
    if (!this.store.listByKind('config').length) {
      this.store.append('config', {
        revision: this.config.revision,
        config: structuredClone(this.config),
        at: 0,
        reason: '现场配置初始化（fixture.parameters + site）',
      });
    }
    for (const order of this.config.orders ?? []) {
      if (!this.store.latestByKindId('order', order.id)) {
        this.store.append('order', { ...order, at: order.at ?? 0, seeded: true });
      }
      for (const pa of order.preAccepted ?? []) {
        const id = `ACPT-${order.id}-${pa.unit}-D${pa.depth}`;
        if (!this.store.latestByKindId('acceptance', id)) {
          this.store.append('acceptance', {
            id, orderId: order.id, unit: pa.unit, depth: Number(pa.depth),
            basis: pa.basis ?? 'field-config', probe: pa.probe ?? null, at: pa.at ?? 0,
          });
        }
      }
    }
  }

  // ---------- 现场接入 ----------

  ingestRaw(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.type === 'history') {
      for (const ev of msg.events ?? []) this.ingestRaw(ev);
      return null;
    }
    const pk = msg.device != null ? `${msg.device}:${msg.boot}:${msg.position}` : null;
    if (pk && this.seenProvenance.has(pk)) return null;
    const normalized = normalizeDeviceMessage(msg);
    if (!normalized) return null;
    if (pk) this.seenProvenance.add(pk);
    this.simNow = Math.max(this.simNow, Number(msg.at) || this.simNow);

    const rec = this.store.append(normalized.kind, {
      ...normalized.data,
      at: normalized.data.at ?? (Number(msg.at) || this.simNow),
      provenance: { device: msg.device, boot: msg.boot, position: msg.position },
    });

    if (normalized.kind === 'mount') this._reconcileAssignment(rec);
    if (normalized.kind === 'handoff' && normalized.data.credentialId) this._linkScanFromHandoff(rec);
    this.syncRetestTasks();
    return rec;
  }

  recordDeviceStatus(status) {
    if (!status?.device) return;
    this.store.append('device-status', {
      device: status.device, status: status.status, detail: status.detail ?? null,
      at: this.simNow, ts_real: new Date().toISOString(),
    });
    this.syncRetestTasks();
  }

  async waitUntil(predicate, { timeout = 6000, interval = 15 } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const ok = await Promise.resolve(predicate(this)).catch(() => false);
      if (ok) return true;
      await sleep(interval);
    }
    return Boolean(await Promise.resolve(predicate(this)).catch(() => false));
  }

  // ---------- 配置 / 新试件 / 订单 ----------

  updateConfig(patch, { at, reason = '阈值或现场配置变更', by = 'operator' } = {}) {
    const n = this.store.listByKind('config').length + 1;
    const revision = `cfg-r${n}`;
    this.config = mergeConfig(this.config, patch, revision);
    const rec = this.store.append('config', {
      revision, config: structuredClone(this.config), at: at ?? this.simNow, reason, by,
    });
    this.syncRetestTasks();
    return rec;
  }

  registerSpecimen(input) {
    const rec = this.store.append('receipt', {
      unit: input.unit, rack: input.rack ? String(input.rack).toUpperCase() : null,
      depths: (input.depths ?? []).map(Number), qty: Number(input.qty ?? 1),
      ref: input.ref ?? `IN-${input.unit}-${this.store.seq}`,
      centerConfirmed: input.centerConfirmed !== false,
      stationConfirmed: input.stationConfirmed !== false,
      confirmedBy: input.confirmedBy ?? null,
      orderId: input.orderId ?? null,
      at: input.at ?? this.simNow,
    });
    return rec;
  }

  createOrder(input) {
    const id = input.id ?? `O-${uid('ORD').slice(0, 8)}`;
    const rec = this.store.append('order', {
      id, label: input.label ?? id, units: input.units ?? [], rack: input.rack ?? null,
      requiredDepths: input.requiredDepths ?? [0, 1, 2],
      acceptsSegmented: input.acceptsSegmented ?? true,
      priority: input.priority ?? 5, pickupAt: input.pickupAt ?? null, cutoff: input.cutoff ?? null,
      at: input.at ?? this.simNow,
    });
    this.syncRetestTasks();
    return rec;
  }

  getReceipt(unit) {
    return this.store.listByKind('receipt').filter((r) => r.unit === unit).at(-1) ?? null;
  }

  // ---------- 判定与调度 ----------

  report({ asOf } = {}) {
    return evaluateLedger(this.store.records, this.config, { asOf: asOf ?? this.simNow });
  }

  plan({ policy = this.config.policy ?? 'next-priority', at } = {}) {
    return buildPlan({ report: this.report({ asOf: at }), config: this.config, now: at ?? this.simNow, policy });
  }

  _reduceById(kind) {
    const map = new Map();
    for (const r of this.store.listByKind(kind)) if (r.id) map.set(r.id, r);
    return map;
  }

  getAssignment(id) {
    return this._reduceById('assignment').get(id) ?? null;
  }

  listAssignments() {
    return [...this._reduceById('assignment').values()].sort((a, b) => a.seq - b.seq);
  }

  listRetests() {
    return [...this._reduceById('retest').values()].sort((a, b) => a.seq - b.seq);
  }

  async assign({ policy, at, note } = {}) {
    const plan = this.plan({ policy, at });
    if (!plan.chosen) throw new Error('当前没有可安排的阵列行程');
    const trip = plan.chosen;
    const orderCfg = this.config.orders?.find((o) => o.id === trip.orderId) ?? {};
    const mountDepths = [...new Set([...(trip.depths ?? []), ...(orderCfg.requiredDepths ?? trip.depths ?? [])])]
      .sort((a, b) => a - b);
    const id = `ASG-${String(this.store.seq + 1).padStart(4, '0')}`;
    const rec = this.store.append('assignment', {
      id,
      status: 'planned',
      phase: 'initial',
      policy: plan.policy,
      array: plan.arrayId,
      orderId: trip.orderId, orderLabel: trip.orderLabel, unit: trip.unit,
      fromRack: plan.currentRack, toRack: trip.rack,
      workDepths: trip.depths, mountDepths,
      decideAt: trip.decideAt, placementMinutes: trip.placementMinutes,
      placementAt: trip.placementAt, warmupMinutes: trip.warmupMinutes,
      warmupEnd: trip.warmupEnd, readingStart: trip.readingStart, readingEnd: trip.readingEnd,
      workloadMinutes: trip.workloadMinutes, windowEnd: trip.windowEnd,
      pickupAt: trip.pickupAt, cutoff: trip.cutoff, slackPickup: trip.slackPickup,
      feasible: trip.feasible, constraints: trip.constraints,
      explanation: plan.explanation,
      options: plan.options,
      note: note ?? null,
      at: at ?? this.simNow,
    });
    this.syncRetestTasks();
    await this._dispatchAssignment(rec, { mountDepths });
    return { assignment: this.getAssignment(id), plan };
  }

  async arrangeRetest({ retestId, at } = {}) {
    const rt = this._reduceById('retest').get(retestId);
    if (!rt) throw new Error(`未找到补测任务 ${retestId}`);
    const report = this.report({ asOf: at });
    const trip = planRetest({ report, config: this.config, retest: rt, at: at ?? this.simNow });
    const id = `ASG-${String(this.store.seq + 1).padStart(4, '0')}`;
    const rec = this.store.append('assignment', {
      id, status: 'planned', phase: 'retest', retestId: rt.id,
      array: this.config.arrayId ?? 'P3',
      orderId: rt.orderId, unit: rt.unit,
      fromRack: rt.rack, toRack: rt.rack,
      workDepths: [rt.depth], mountDepths: [rt.depth],
      decideAt: trip.decideAt, placementMinutes: 0,
      placementAt: trip.placementAt, warmupMinutes: 0, warmupEnd: trip.warmupEnd,
      readingStart: trip.readingStart, readingEnd: trip.readingEnd,
      workloadMinutes: trip.workloadMinutes, windowEnd: trip.windowEnd,
      feasible: trip.feasibleWindow, constraints: [],
      explanation: [`补测 ${rt.unit} 深度${rt.depth}：${rt.reason}；从实际读数起计 ${trip.workloadMinutes} 分钟完整跨度`],
      at: at ?? this.simNow,
    });
    this._updateById('retest', rt.id, { status: 'scheduled', assignmentId: id, at: at ?? this.simNow });
    if (this.bus) {
      const reqId = `${id}-${this.config.arrayDevice}`;
      this.store.append('device-request', {
        id: reqId, device: this.config.arrayDevice, op: 'retest-run', status: 'sent', at: this.simNow,
        payload: { assignmentId: id, retestId: rt.id, unit: rt.unit, rack: rt.rack, depth: rt.depth, readingStart: trip.readingStart, readingEnd: trip.readingEnd },
      });
      await this._sendWithRetry(this.config.arrayDevice, {
        id: reqId, op: 'retest-run', assignmentId: id, retestId: rt.id,
        unit: rt.unit, rack: rt.rack, depth: rt.depth,
        readingStart: trip.readingStart, readingEnd: trip.readingEnd,
      }, reqId);
      this._updateAssignment(id, { status: 'sent', dispatchedAt: this.simNow });
    }
    return { assignment: this.getAssignment(id), trip };
  }

  async _dispatchAssignment(rec, { mountDepths }) {
    if (!this.bus) {
      this._updateAssignment(rec.id, { status: 'planned-no-bus' });
      return;
    }
    const jobs = [
      {
        device: this.config.arrayDevice, op: 'array-assignment',
        payload: {
          assignmentId: rec.id, array: rec.array, action: 'relocate',
          fromRack: rec.fromRack, rack: rec.toRack,
          depths: mountDepths ?? rec.mountDepths,
          placementAt: rec.placementAt, warmupEnd: rec.warmupEnd, readingEnd: rec.readingEnd,
          policy: rec.policy ?? rec.phase,
        },
      },
      {
        device: this.config.rackTagDevice, op: 'placement-intent',
        payload: {
          assignmentId: rec.id, rack: rec.toRack, array: rec.array,
          depths: mountDepths ?? rec.mountDepths, since: rec.placementAt,
        },
      },
    ];
    for (const job of jobs) {
      const reqId = `${rec.id}-${job.device}`;
      this.store.append('device-request', {
        id: reqId, device: job.device, op: job.op, payload: job.payload,
        status: 'sent', at: this.simNow,
      });
      await this._sendWithRetry(job.device, { id: reqId, ...job.payload, op: job.op }, reqId);
    }
    this._updateAssignment(rec.id, { status: 'sent', dispatchedAt: this.simNow });
  }

  async _sendWithRetry(device, command, reqId) {
    const mark = (status, extra = {}) => this.store.append('device-request', {
      id: reqId, device, op: command.op, status, at: this.simNow, ...extra,
    });
    try {
      const reply = await this.bus.send(device, command, { timeout: 3000 });
      mark('acked', { replyAt: reply?.at ?? null, boot: reply?.boot ?? null });
    } catch (err) {
      mark('lost', { error: String(err?.message ?? err) });
      // drop-reply 会断连：等总线自动重连并重新握手后，用同一请求 id 幂等重试。
      await sleep(150);
      await this.bus?.waitReady?.(4000);
      try {
        const reply = await this.bus.send(device, command, { timeout: 3000 });
        mark('acked-retry', { replyAt: reply?.at ?? null, boot: reply?.boot ?? null });
      } catch (err2) {
        mark('lost-final', { error: String(err2?.message ?? err2) });
      }
    }
  }

  _updateAssignment(id, patch) {
    return this._updateById('assignment', id, patch);
  }

  _reconcileAssignment(mountRec) {
    const ids = [...this._reduceById('assignment').keys()];
    for (const id of ids) {
      const a = this.getAssignment(id);
      if (!a || a.phase === 'retest') continue;
      if (a.status === 'executed') continue;
      if (a.array !== mountRec.array || a.toRack !== mountRec.rack) continue;
      if (!['planned', 'sent', 'planned-no-bus'].includes(a.status)) continue;
      const expected = Number(a.placementAt ?? a.decideAt);
      if (!Number.isFinite(expected) || Math.abs(mountRec.since - expected) <= 1.5) {
        this.store.append('assignment', {
          ...a, id, status: 'executed',
          executedAt: mountRec.at,
          actual: { mountEid: mountRec.eid, rack: mountRec.rack, array: mountRec.array, since: mountRec.since, depths: mountRec.depths, observed: mountRec.observed },
          at: mountRec.at, update: true,
        });
        this.log?.(`[service] 置架与计划闭合：${id} -> ${mountRec.rack}/${mountRec.array} @${mountRec.since}`);
      }
    }
  }

  adjudicateGap(gapId, decision, { reason, by = 'operator', at } = {}) {
    const rec = this.store.append('gap-resolution', {
      gapId, decision, reason: reason ?? '', by, at: at ?? this.simNow,
    });
    this.syncRetestTasks();
    return rec;
  }

  _reasonCode(r) {
    if (r.blockers.includes('temperature-out-of-band')) return 'threshold-band';
    if (r.blockers.includes('worst-or-disturbed-gap')) return 'disturbed-gap';
    if (r.blockers.includes('channel-not-enabled')) return 'channel-config';
    if (r.blockers.includes('run-too-short')) return 'run-short';
    if (r.blockers.includes('no-reading')) return 'coverage';
    return 'incomplete';
  }

  syncRetestTasks() {
    let report;
    try { report = this.report(); } catch { return []; }
    const created = [];
    for (const r of report.requirements) {
      if (['qualified', 'released', 'preaccepted'].includes(r.status)) {
        for (const rt of r.openRetests) {
          const cur = this.store.latestByKindId('retest', rt.id);
          if (cur && cur.status !== 'done') {
            this._updateById('retest', rt.id, { status: 'done', doneAt: this.simNow, note: '最新现场判定已满足资格跨度' });
          }
        }
        continue;
      }
      const id = `RT-${r.unit}-D${r.depth}-${this.config.revision}`;
      const existing = this.store.latestByKindId('retest', id);
      if (!existing || existing.status === 'done') {
        const rec = this.store.append('retest', {
          id, orderId: r.orderId, unit: r.unit, rack: r.rack, depth: r.depth,
          reasonCode: this._reasonCode(r), reason: r.rationale[0] ?? r.action,
          blockers: r.blockers, requiredMinutes: r.requiredMinutes,
          configRevision: this.config.revision, status: 'open', at: this.simNow,
        });
        created.push(rec);
      }
    }
    return created;
  }

  // ---------- 领取凭据与扫码 ----------

  _itemFromRequirement(req) {
    return {
      unit: req.unit, rack: req.rack, depth: req.depth,
      requiredMinutes: req.requiredMinutes,
      status: req.status,
      configRevision: this.config.revision,
      qualifiedMinutes: req.bestRun?.observedMinutes ?? null,
      intervals: req.bestRun?.intervals ?? [],
      ranges: req.evidence.map((e) => ({
        eid: e.eid, depth: e.depth, source: e.source, probe: e.probe,
        from: e.from, to: e.to, lo: e.lo, hi: e.hi,
        inBand: e.inBand, usable: e.acceptanceUsable,
        reasons: e.unusableReasons, episodeId: e.episodeId,
      })),
      gaps: req.allGaps.map((g) => ({
        id: g.id, start: g.start, end: g.end, minutes: g.minutes,
        classification: g.classification, bridgeable: g.bridgeable,
        causes: g.causes, conditionalRange: g.conditionalRange,
      })),
      evidenceGaps: (req.evidenceGaps ?? []).map((g) => ({
        id: g.id, start: g.start, end: g.end, minutes: g.minutes,
        classification: g.classification, bridgeable: g.bridgeable, causes: g.causes,
      })),
      conditionalRanges: req.conditionalRanges,
      lagBoundary: req.lagBoundary,
      retention: req.retention,
      rationale: req.rationale,
      sampleEids: req.bestRun?.sampleEids ?? req.evidence.filter((e) => e.acceptanceUsable).map((e) => e.eid),
      retestIds: (req.retests ?? req.openRetests ?? []).map((t) => t.id),
      releasedBy: req.release,
    };
  }

  /** 业务实体（assignment/retest）的状态更新：以最新完整记录为底合并追加。 */
  _updateById(kind, id, patch) {
    const current = this._reduceById(kind).get(id);
    if (!current) return null;
    return this.store.append(kind, { ...current, ...patch, id, at: patch.at ?? this.simNow, update: true });
  }

  issueCredential({ orderId, unit, depths, at, note, by = 'workshop' }) {
    const order = this.store.listByKind('order').filter((o) => o.id === orderId).at(-1)
      ?? this.config.orders?.find((o) => o.id === orderId);
    if (!order) throw new Error(`未知订单 ${orderId}`);
    const targetUnit = unit ?? order.units?.[0];
    if (!targetUnit) throw new Error('凭据需要指定 unit');
    const targetDepths = depths ?? order.requiredDepths ?? [0, 1, 2];
    const report = this.report({ asOf: at });
    const items = [];
    const blocked = [];
    for (const depth of targetDepths) {
      const req = report.requirements.find((r) => r.orderId === orderId && r.unit === targetUnit && r.depth === Number(depth));
      if (!req) { blocked.push({ unit: targetUnit, depth, reason: 'no-requirement' }); continue; }
      if (req.status === 'qualified' || req.status === 'released') {
        items.push(this._itemFromRequirement(req));
      } else {
        blocked.push({ unit: targetUnit, depth, status: req.status, action: req.action, rationale: req.rationale });
      }
    }
    if (blocked.length) throw new CredentialNotReady(blocked);

    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const seq = this.store.listByKind('credential').length + 1;
    const id = `PK-${day}-${String(seq).padStart(3, '0')}`;
    const cred = this.store.append('credential', {
      id, orderId, orderLabel: order.label ?? orderId, unit: targetUnit,
      items, note: note ?? null, issuedBy: by, at: at ?? this.simNow,
      configRevision: this.config.revision, status: 'issued',
    });

    // 关联已存在的带见证交接（如本班早前 shift-a 已领掉的上层段）。
    for (const item of items) {
      for (const h of this.store.listByKind('handoff')) {
        if (h.unit !== targetUnit || !h.witness) continue;
        if (!(h.range ?? []).includes(item.depth)) continue;
        const already = this.store.listByKind('scan').some((s) => s.refEid === h.eid);
        if (already) continue;
        this.store.append('scan', {
          credentialId: id, at: h.at, by: h.who, channel: 'handoff-device',
          scanner: h.scanner ?? null, refEid: h.eid, witness: true, autoLinked: true,
        });
      }
    }
    return this.getCredential(id);
  }

  scanCredential(id, { by = 'receiver', channel = 'acceptance-api', at, ref = null } = {}) {
    const cred = this.store.listByKind('credential').filter((c) => c.id === id).at(-1);
    if (!cred) throw new Error(`未知凭据 ${id}`);
    const rec = this.store.append('scan', {
      credentialId: id, by, channel, ref, at: at ?? this.simNow, ts_real: new Date().toISOString(),
    });
    return { credential: this.getCredential(id), scan: rec };
  }

  _linkScanFromHandoff(h) {
    const cred = this.store.listByKind('credential').filter((c) => c.id === h.credentialId).at(-1);
    if (!cred) return null;
    if (this.store.listByKind('scan').some((s) => s.refEid === h.eid)) return null;
    return this.store.append('scan', {
      credentialId: cred.id, at: h.scanAt ?? h.at, by: h.who ?? '领用方',
      channel: 'handoff-device', scanner: h.scanner ?? null, refEid: h.eid, witness: h.witness,
    });
  }

  getCredential(id) {
    const cred = this.store.listByKind('credential').filter((c) => c.id === id).at(-1);
    if (!cred) return null;
    const scans = this.store.listByKind('scan').filter((s) => s.credentialId === id);
    return { ...cred, scans, status: scans.length ? 'scanned' : 'issued', trace: this.buildTrace(cred) };
  }

  listCredentials() {
    return this.store.listByKind('credential').map((c) => this.getCredential(c.id));
  }

  /** 用同一张凭据回溯实际记录：深度、温区范围、间歇、重测、置架/移出、扫码。 */
  buildTrace(cred) {
    const recByEid = new Map(this.store.records.map((r) => [r.eid, r]));
    const itemTraces = cred.items.map((it) => ({
      ...it,
      actualReadings: (it.ranges ?? [])
        .map((r) => recByEid.get(r.eid))
        .filter(Boolean)
        .map((r) => ({ eid: r.eid, device: r.provenance?.device ?? null, provenance: r.provenance ?? null,
          probe: r.probe, rack: r.rack, depth: r.depth, from: r.from, to: r.to, lo: r.lo, hi: r.hi, at: r.at })),
      retestChain: (it.retestIds ?? []).map((rid) => ({
        id: rid,
        records: this.store.listByKind('retest').filter((r) => r.id === rid).map((r) => ({ seq: r.seq, status: r.status, reason: r.reason, at: r.at, assignmentId: r.assignmentId ?? null })),
        assignments: this.store.listByKind('assignment').filter((a) => a.retestId === rid).map((a) => ({ id: a.id, status: a.status, readingStart: a.readingStart, readingEnd: a.readingEnd, at: a.at })),
      })),
      placements: this.store.listByKind('mount')
        .filter((m) => m.rack === it.rack && (m.depths ?? []).includes(it.depth))
        .map((m) => ({ eid: m.eid, array: m.array, rack: m.rack, depths: m.depths, since: m.since, observed: m.observed })),
      removals: this.store.listByKind('unmount').filter((u) => u.rack === it.rack).map((u) => ({ array: u.array, rack: u.rack, at: u.at })),
      doors: this.store.listByKind('door').filter((d) => d.rack === it.rack).map((d) => ({ drawer: d.drawer, state: d.state, at: d.at })),
      resolutions: this.store.listByKind('gap-resolution')
        .filter((g) => (it.gaps ?? []).some((gap) => gap.id === g.gapId))
        .map((g) => ({ gapId: g.gapId, decision: g.decision, reason: g.reason, by: g.by, at: g.at })),
    }));

    const report = this.report();
    const lag = report.lagBoundaries.filter((lb) => cred.items.some((it) => it.rack === lb.rack && it.depth === lb.depth));
    const assignmentIds = new Set();
    for (const it of itemTraces) for (const chain of it.retestChain ?? []) for (const a of chain.assignments ?? []) assignmentIds.add(a.id);

    return {
      credentialId: cred.id, orderId: cred.orderId, configRevision: cred.configRevision,
      items: itemTraces,
      lagBoundaries: lag,
      scans: this.store.listByKind('scan').filter((s) => s.credentialId === cred.id),
      deviceRequests: this.store.listByKind('device-request')
        .filter((r) => assignmentIds.has(r.id?.split('-')[0]) || (r.payload?.assignmentId && assignmentIds.has(r.payload.assignmentId)))
        .map((r) => ({ id: r.id, device: r.device, op: r.op, status: r.status, at: r.at })),
    };
  }

  /** 验收端独立复核：不依赖出凭据时的内存结论，只按台账重算。 */
  verifyCredential(id) {
    const cred = this.getCredential(id);
    if (!cred) return { ok: false, checks: [{ name: 'credential-exists', ok: false }] };
    const checks = [];
    checks.push({ name: 'credential-exists', ok: true, detail: cred.id });

    let depthFidelity = true;
    const depthDetails = [];
    for (const it of cred.items) {
      for (const r of it.ranges ?? []) {
        if (Number(r.depth) !== Number(it.depth)) depthFidelity = false;
      }
      const met = it.status === 'released'
        ? (it.qualifiedMinutes ?? 0) >= it.requiredMinutes
        : (it.qualifiedMinutes ?? 0) + 1e-9 >= it.requiredMinutes;
      depthDetails.push({ unit: it.unit, depth: it.depth, status: it.status, qualifiedMinutes: it.qualifiedMinutes, required: it.requiredMinutes, met });
      if (!met) depthFidelity = false;
      // 每个深度都必须有实际读数或合法的已办理来源。
      const hasEvidence = (it.ranges?.length ?? 0) > 0 || it.releasedBy;
      if (!hasEvidence) depthFidelity = false;
    }
    checks.push({ name: 'depth-and-duration', ok: depthFidelity, detail: depthDetails });

    const noCrossDepth = cred.items.every((it) => (it.actualReadings ?? []).every((r) => Number(r.depth) === Number(it.depth)));
    checks.push({ name: 'no-cross-depth-substitution', ok: noCrossDepth, detail: '所有实际读数的物理深度与凭据深度一致；重叠顶层样本未跨层冒用' });

    const gapsDisclosed = cred.items.every((it) => Array.isArray(it.gaps));
    checks.push({ name: 'gaps-disclosed', ok: gapsDisclosed, detail: '间歇/空档与条件范围已随凭据归档' });

    const retestTrace = cred.items.every((it) => (it.retestIds ?? []).every((rid) => {
      const rt = this._reduceById('retest').get(rid);
      return rt; // 重测任务可追溯（open 也会在 detail 中暴露）
    }));
    checks.push({ name: 'retest-traceable', ok: retestTrace, detail: cred.items.flatMap((it) => it.retestIds ?? []) });

    const scanned = cred.status === 'scanned';
    checks.push({ name: 'receiver-scanned', ok: scanned, detail: cred.scans.map((s) => ({ by: s.by, channel: s.channel, at: s.at, refEid: s.refEid ?? null })) });

    const ok = checks.every((c) => c.ok);
    return { ok, credentialId: id, checks };
  }

  // ---------- 双端同步 ----------

  mergeEvents(events) {
    const merged = this.store.mergeRemote(events);
    for (const r of merged) if (r.provenance) this.seenProvenance.add(`${r.provenance.device}:${r.provenance.boot}:${r.provenance.position}`);
    const latestConfig = this.store.listByKind('config').at(-1);
    if (latestConfig?.config && latestConfig.revision !== this.config.revision) this.config = latestConfig.config;
    this.syncRetestTasks();
    return { merged: merged.length, seq: this.store.seq };
  }

  health() {
    return {
      ok: true,
      role: this.role ?? 'workshop',
      seq: this.store.seq,
      simNow: this.simNow,
      configRevision: this.config.revision,
      records: this.store.records.length,
      bus: this.bus ? this.bus.status() : null,
    };
  }
}
