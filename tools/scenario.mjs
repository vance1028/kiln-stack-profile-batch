#!/usr/bin/env node
// 运行完整联调脚本：台架替身 + 服务 + 验收端，两幕叙事 + 不变量断言，输出中文交接报告。
// 用法：npm run scenario [-- --dir data/scenario/run-xxx]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runScenario } from '../src/scenario.mjs';

const dirIdx = process.argv.indexOf('--dir');
const argDir = dirIdx >= 0 ? process.argv[dirIdx + 1] : null;
const baseDir = argDir ?? join(process.cwd(), 'data', 'scenario', `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
mkdirSync(baseDir, { recursive: true });

const result = await runScenario({ baseDir, writeReport: true });

console.log('\n================ 交接报告摘要 ================');
if (result.act1) {
  const a = result.act1;
  console.log(`\n【第一幕】${a.title}`);
  for (const b of a.beats) console.log(`  - ${b}`);
  if (a.planComparison) {
    console.log('  策略时间账（决策 t=18，阵列 P3 当时在 R1）：');
    for (const key of ['nextPriority', 'oldPriority']) {
      console.log(`   * ${key}:`);
      for (const t of a.planComparison[key]) {
        if (t.rack == null) continue;
        console.log(`      ${t.kind} ${t.orderId} -> ${t.rack}: 置架${t.placementAt} 暖机止${t.warmupEnd} 读完${t.readingEnd} 可行=${t.feasible}${t.slackPickup != null ? ` 距下架余${t.slackPickup}` : ''}${t.earliestAfterPrevious ? ` 折返后读完=${t.earliestAfterPrevious}` : ''}`);
      }
    }
  }
  console.log(`  凭据：${a.credentials.join(', ')}`);
}
if (result.act2?.trace) {
  const t = result.act2.trace;
  console.log(`\n【第二幕】新领取凭据 ${t.credentialId}（扫码：${t.scannedBy.map((s) => `${s.by}/${s.channel}@t${s.at}`).join('；')}）`);
  for (const it of t.items) {
    console.log(`  D${it.depth} [${it.status}] 要求${it.required}分 实得${it.qualified}分`);
    for (const r of it.ranges) console.log(`      实值段 ${r}`);
    for (const g of it.gaps) console.log(`      间歇   ${g}`);
    console.log(`      重测链 ${it.retests.join(', ')}`);
  }
  for (const l of t.lagBoundaries) console.log(`  滞后保留 ${l.rack} D${l.depth}: 滞后[${l.range}] 最晚边界 t=${l.latest}`);
}
console.log(`\n断言 ${result.checks.filter((c) => c.ok).length}/${result.checks.length} 通过；台账与报告目录：${result.baseDir}`);
if (result.fatal) console.error('场景异常:', result.fatal.error);
process.exit(result.ok ? 0 : 1);
