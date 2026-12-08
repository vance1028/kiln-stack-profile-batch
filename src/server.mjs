#!/usr/bin/env node
// 服务入口：
//   node src/server.mjs [--fixture fixtures/station.json] [--site fixtures/site.json]
//     [--data data/local] [--port 8200] [--role workshop|acceptance]
//     [--with-bench] [--addresses bench-addresses.json] [--sync-from http://127.0.0.1:8200]
// 车间端默认连接 fixture 中全部设备替身：--with-bench 自动拉起台架；
// --addresses 接入 `npm run bench` 打印/重定向保存的地址 JSON；
// 验收端默认只跑台账与复核，可用 --sync-from 拉取。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { LedgerStore } from './store.mjs';
import { KilnService } from './service.mjs';
import { DeviceBus } from './bus.mjs';
import { startHttp } from './http.mjs';
import { buildConfig } from './domain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function parseArgs(argv) {
  const args = { port: 8200, host: '127.0.0.1', role: 'workshop', data: join(root, 'data', 'local') };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--fixture') args.fixture = resolve(next());
    else if (a === '--site') args.site = resolve(next());
    else if (a === '--data') args.data = resolve(next());
    else if (a === '--port') args.port = Number(next());
    else if (a === '--host') args.host = next();
    else if (a === '--role') args.role = next();
    else if (a === '--with-bench') args.withBench = true;
    else if (a === '--addresses') args.addresses = resolve(next());
    else if (a === '--sync-from') args.syncFrom = next();
  }
  args.fixture ??= join(root, 'fixtures', 'station.json');
  args.site ??= existsSync(join(root, 'fixtures', 'site.json')) ? join(root, 'fixtures', 'site.json') : null;
  return args;
}

async function spawnBench(fixturePath) {
  const benchPath = join(root, 'tools', 'bench.mjs');
  const child = spawn(process.execPath, [benchPath, fixturePath], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const rl = createInterface({ input: child.stdout });
  const addresses = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('台架启动超时')), 5000);
    rl.on('line', (line) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed.devices && parsed.controller) { clearTimeout(timer); resolve(parsed); }
      } catch { /* 非地址行 */ }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`台架退出 code=${code}`)); });
  });
  return { child, addresses, stop: () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGINT'); setTimeout(resolve, 1000); }) };
}

async function syncOnce(service, base, cursorFile) {
  let cursor = 0;
  try { cursor = JSON.parse(readFileSync(cursorFile, 'utf8')).cursor ?? 0; } catch { /* 首次 */ }
  const res = await fetch(`${base}/api/sync/events?after=${cursor}`);
  const body = await res.json();
  if (!body.ok) throw new Error('sync pull failed');
  const { merged, seq } = service.mergeEvents(body.data.events);
  if (seq > cursor) writeFileSync(cursorFile, JSON.stringify({ cursor: seq, at: new Date().toISOString() }));
  return { pulled: body.data.events.length, merged, cursor: seq };
}

async function main() {
  const args = parseArgs(process.argv);
  const fixture = JSON.parse(await readFile(args.fixture, 'utf8'));
  const site = args.site ? JSON.parse(await readFile(args.site, 'utf8')) : {};
  const config = buildConfig(fixture, site);

  mkdirSync(args.data, { recursive: true });
  const store = new LedgerStore(args.data);
  const service = new KilnService({ store, config, logger: (msg) => console.log(msg) });
  service.role = args.role;

  let bench = null;
  let bus = null;
  let deviceAddresses = null;
  if (args.withBench) {
    bench = await spawnBench(args.fixture);
    deviceAddresses = bench.addresses.devices;
    writeFileSync(join(args.data, 'bench-addresses.json'), JSON.stringify(bench.addresses, null, 2));
    console.log(`[server] 台架地址已写入 ${join(args.data, 'bench-addresses.json')}`);
  } else if (args.addresses) {
    const parsed = JSON.parse(await readFile(args.addresses, 'utf8'));
    deviceAddresses = parsed.devices ?? parsed;
    console.log(`[server] 使用外部台架地址文件 ${args.addresses}`);
  }

  if (args.role === 'workshop' && deviceAddresses) {
    bus = new DeviceBus(deviceAddresses, fixture.devices, {});
    service.attachBus(bus);
    await bus.start();
    await bus.waitReady(4000);
    console.log('[server] 设备总线已连接:', JSON.stringify(bus.status()));
  } else if (args.role === 'workshop') {
    console.log('[server] 未连接设备：可用 --with-bench 自动拉起台架，或用 --addresses <bench地址JSON> 接入已运行的台架（当前为台账/API 模式）');
  }

  const http = await startHttp(service, { port: args.port, host: args.host, role: args.role });
  console.log(`[server] ${args.role} 服务: http://${args.host}:${http.port} （仪表盘 / ，API /api/report）`);

  let syncTimer = null;
  if (args.role === 'acceptance' && args.syncFrom) {
    const cursorFile = join(args.data, 'sync-cursor.json');
    const tick = async () => {
      try { const r = await syncOnce(service, args.syncFrom, cursorFile); if (r.pulled) console.log('[sync]', JSON.stringify(r)); }
      catch (e) { console.log('[sync] 对端暂不可达：', e.message); }
    };
    await tick();
    syncTimer = setInterval(tick, 1500);
    syncTimer.unref?.();
  }

  const shutdown = async () => {
    clearInterval(syncTimer);
    await http.close();
    await bus?.stop();
    await bench?.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => { console.error('[server] 启动失败:', err); process.exit(1); });
