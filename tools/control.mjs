#!/usr/bin/env node
// 手工驱动台架控制端（JSON 行）。用法：
//   node tools/control.mjs <controllerPort|bench-addresses.json> '<json 命令>'
// 例：
//   node tools/control.mjs data/local/bench-addresses.json '{"op":"advance","to":18}'
//   node tools/control.mjs 34527 '{"op":"inject","id":"array","kind":"sample","body":{...}}'
//   node tools/control.mjs 34527 '{"op":"requests"}'
import { existsSync, readFileSync } from 'node:fs';
import { ControlClient } from '../src/bus.mjs';

const target = process.argv[2];
const raw = process.argv[3];
if (!target || !raw) {
  console.error('用法: node tools/control.mjs <端口|bench-addresses.json> <JSON命令>');
  process.exit(2);
}
let port = Number(target);
if (existsSync(target)) {
  const addr = JSON.parse(readFileSync(target, 'utf8'));
  port = addr.controller ?? addr.controllerPort;
}
if (!Number.isInteger(port)) {
  console.error('无法解析控制端端口');
  process.exit(2);
}
const message = JSON.parse(raw);
const client = await new ControlClient(port).connect();
try {
  const reply = await client.call(message);
  process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
} catch (err) {
  console.error(String(err.message ?? err));
  process.exit(1);
} finally {
  client.close();
  setTimeout(() => process.exit(0), 50);
}
