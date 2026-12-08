import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScenario } from '../src/scenario.mjs';

test('完整两幕联调（真实回环报文 + 双端同步 + 扫码）全部不变量通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-scenario-test-'));
  const result = await runScenario({ baseDir: dir, logger: () => {} });
  if (!result.ok) {
    const failed = result.checks.filter((c) => !c.ok).map((c) => `${c.name} :: ${JSON.stringify(c.detail)}`);
    assert.fail(`场景存在失败断言或异常：\n${failed.join('\n')}\n${result.fatal?.stack ?? ''}`);
  }
  assert.ok(result.checks.length >= 50, `断言数应 >=50，实际 ${result.checks.length}`);
  assert.equal(result.act1.credentials.length, 2);
  assert.match(result.act2.credential, /^PK-\d{8}-\d{3}$/);
  // 关键叙事结论在结果中可查。
  const nextPlan = result.act1.planComparison.nextPriority.find((t) => t.orderId === 'O-NEXT');
  assert.equal(nextPlan.readingEnd, 41);
  assert.equal(nextPlan.slackPickup, 2);
  const oldSecond = result.act1.planComparison.nextPriority.find((t) => t.orderId === 'O-OLD');
  assert.equal(oldSecond.earliestAfterPrevious, 64);
  assert.ok(result.act2.trace.lagBoundaries.some((l) => l.rack === 'R3' && l.depth === 2 && l.latest === 80));
});
