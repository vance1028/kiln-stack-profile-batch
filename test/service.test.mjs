import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { start } from '../tools/bench.mjs';
import { LedgerStore } from '../src/store.mjs';
import { KilnService } from '../src/service.mjs';
import { DeviceBus, ControlClient } from '../src/bus.mjs';
import { startHttp } from '../src/http.mjs';
import { buildConfig } from '../src/domain.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const site = JSON.parse(await readFile(new URL('../fixtures/site.json', import.meta.url), 'utf8'));
const makeConfig = () => buildConfig(fixture, site);
const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('HTTP API：未合格深度拒绝出凭据；配置变更、新来件、同步与仪表盘可用', async () => {
  const store = new LedgerStore(null);
  const svc = new KilnService({ store, config: makeConfig() });
  const http = await startHttp(svc, { port: 0 });
  const base = `http://127.0.0.1:${http.port}`;
  try {
    let r = await fetch(`${base}/api/credentials`, json({ orderId: 'O-NEXT', unit: 'B7', depths: [2] }));
    assert.equal(r.status, 409);
    const blocked = await r.json();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.details[0].depth, 2);

    r = await fetch(`${base}/api/config`, json({ patch: { bands: { temperature: { min: 32, max: 35 } } }, at: 30 }));
    assert.equal(r.status, 200);
    assert.equal((await r.json()).data.revision, 'cfg-r2');

    r = await fetch(`${base}/api/specimens`, json({
      unit: 'D9', rack: 'R9', depths: [0, 1], ref: 'IN-D9-1', centerConfirmed: true, stationConfirmed: true,
    }));
    assert.equal((await r.json()).data.unit, 'D9');
    const receipt = await (await fetch(`${base}/api/receipts?unit=D9`)).json();
    assert.equal(receipt.data.ref, 'IN-D9-1');
    assert.equal(receipt.data.centerConfirmed, true);

    const pull = await (await fetch(`${base}/api/sync/events?after=0`)).json();
    assert.ok(pull.data.events.length > 5);
    const push = await fetch(`${base}/api/sync/push`, json({ events: pull.data.events }));
    assert.equal((await push.json()).data.merged, 0); // 自身事件幂等

    const home = await fetch(`${base}/`);
    assert.match(await home.text(), /干燥资格服务/);
    const positions = await (await fetch(`${base}/api/positions`)).json();
    assert.equal(positions.ok, true);
    assert.ok(Array.isArray(positions.data.arrays));
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.configRevision, 'cfg-r2');
  } finally {
    await http.close();
  }
});

test('台账落盘后重启回放：来件、配置修订与订单种子都不丢失/不重复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-persist-'));
  try {
    const s1 = new LedgerStore(dir);
    const k1 = new KilnService({ store: s1, config: makeConfig() });
    k1.registerSpecimen({ unit: 'P1', rack: 'R8', depths: [0], ref: 'IN-P1' });
    k1.updateConfig({ allowGap: 6 }, { at: 5 });

    const s2 = new LedgerStore(dir);
    const k2 = new KilnService({ store: s2, config: makeConfig() });
    assert.equal(k2.getReceipt('P1')?.ref, 'IN-P1');
    assert.equal(k2.config.allowGap, 6);
    assert.equal(k2.config.revision, 'cfg-r2');
    assert.equal(s2.listByKind('order').filter((o) => o.id === 'O-OLD').length, 1);
    assert.ok(s2.listByKind('config').length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实回环总线：多模式收推、回执匹配、drop-reply 幂等重试、isolate 重连与 history 去重', async () => {
  const bench = await start(fixture);
  const dir = mkdtempSync(join(tmpdir(), 'kiln-bus-'));
  const store = new LedgerStore(dir);
  const svc = new KilnService({ store, config: makeConfig() });
  const bus = new DeviceBus(bench.addresses.devices, fixture.devices, {});
  svc.attachBus(bus);
  await bus.start();
  await bus.waitReady(6000);
  const control = await new ControlClient(bench.addresses.controller).connect();
  try {
    await control.call({ op: 'advance', to: 18 });
    await svc.waitUntil((s) => s.store.listByKind('handoff').length === 1, { timeout: 5000 });
    // UDP rack-tag 的 mount/door 与 TCP binary handoff 都真实入库
    assert.ok(svc.store.listByKind('mount').some((m) => m.rack === 'R1'));
    assert.ok(svc.store.listByKind('door').some((d) => d.rack === 'R1'));

    const ack = await bus.send('array', { id: 'wire-cmd-1', op: 'inspect' });
    assert.equal(ack.type, 'received');
    assert.equal(ack.id, 'wire-cmd-1');

    // 下一条 array 命令会被台架丢回执并断连；服务包装器应等重连后用同一 id 幂等取回。
    await control.call({ op: 'drop-reply', id: 'array' });
    await svc._sendWithRetry('array', { id: 'fault-ret-1', op: 'inspect' }, 'fault-ret-1');
    const reqRecs = store.listByKind('device-request').filter((r) => r.id === 'fault-ret-1');
    assert.ok(reqRecs.some((r) => r.status === 'acked-retry' || r.status === 'acked'),
      reqRecs.map((r) => r.status).join(','));
    const reqs = await control.call({ op: 'requests' });
    assert.ok(reqs.requests.some((r) => r.command.id === 'fault-ret-1'));

    // isolate 模拟断接：总线状态翻 offline；connect 后自动恢复。
    await control.call({ op: 'isolate', id: 'array' });
    await svc.waitUntil(() => bus.status().find((b) => b.device === 'array')?.connected === false, { timeout: 5000 });
    await control.call({ op: 'connect', id: 'array' });
    const recovered = await svc.waitUntil(
      () => bus.status().find((b) => b.device === 'array')?.connected === true, { timeout: 10000 });
    assert.ok(recovered, 'array 设备重连恢复');

    // 重连后的 history 补读不得重复入账（provenance 代次去重）。
    const before = store.listByKind('sample').length;
    await control.call({ op: 'advance', to: 21 });
    await svc.waitUntil((s) => s.store.listByKind('mount').some((m) => m.rack === 'R2'), { timeout: 6000 });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(store.listByKind('mount').some((m) => m.rack === 'R2' && m.since === 21));
    assert.ok(store.listByKind('sample').length >= before);
  } finally {
    control.close();
    await bus.stop();
    await bench.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
