// 本地事件台账：append-only JSONL + 内存回放。车间端与验收端各持一份，
// 通过 /api/sync 按 eid 幂等交换；进程重启后从 ledger.jsonl 恢复全部现场记录。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { uid } from './domain.mjs';

export class LedgerStore {
  constructor(dir = null) {
    this.dir = dir;
    this.file = dir ? join(dir, 'ledger.jsonl') : null;
    this.records = [];
    this.eids = new Set();
    this.seq = 0;
    if (this.file) {
      mkdirSync(dir, { recursive: true });
      if (existsSync(this.file)) this._replay();
    }
  }

  _replay() {
    const text = readFileSync(this.file, 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const rec = JSON.parse(trimmed);
      this.records.push(rec);
      this.eids.add(rec.eid);
      this.seq = Math.max(this.seq, Number(rec.seq) || 0);
    }
  }

  append(kind, data = {}) {
    const rec = { ...data, eid: uid('evt'), seq: ++this.seq, ts: new Date().toISOString(), kind };
    if (this.file) appendFileSync(this.file, `${JSON.stringify(rec)}\n`, 'utf8');
    this.records.push(rec);
    this.eids.add(rec.eid);
    return rec;
  }

  /** 合并对端台账记录；eid 已存在则跳过（幂等同步）。 */
  mergeRemote(records = []) {
    const merged = [];
    for (const incoming of records) {
      if (!incoming?.eid || this.eids.has(incoming.eid)) continue;
      const rec = { ...incoming, seq: ++this.seq, ts: incoming.ts ?? new Date().toISOString(), imported: true };
      if (this.file) appendFileSync(this.file, `${JSON.stringify(rec)}\n`, 'utf8');
      this.records.push(rec);
      this.eids.add(rec.eid);
      merged.push(rec);
    }
    this.records.sort((a, b) => (a.seq - b.seq) || String(a.eid).localeCompare(String(b.eid)));
    return merged;
  }

  eventsAfter(seq) {
    return this.records.filter((r) => Number(r.seq) > Number(seq ?? 0));
  }

  latestByKindId(kind, id) {
    let found = null;
    for (const r of this.records) if (r.kind === kind && r.id === id) found = r;
    return found;
  }

  listByKind(kind) {
    return this.records.filter((r) => r.kind === kind);
  }
}
