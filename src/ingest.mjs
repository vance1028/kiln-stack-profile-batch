// 把台架替身推送的原始报文归一为台账领域记录。原始字段全部保留在 data 中，
// 并附带 provenance（device/boot/position）用于代次去重与追溯。
import { normalizeRack, normalizeDepth, num } from './domain.mjs';

const DEVICE_SOURCE = { summary: 'summary', array: 'array' };

export function normalizeDeviceMessage(msg) {
  if (!msg || typeof msg !== 'object' || !msg.kind) return null;
  const body = msg.body ?? {};
  const device = msg.device;

  switch (msg.kind) {
    case 'sample': {
      const depth = normalizeDepth(body.depth);
      if (depth == null || body.from == null || body.to == null) return null;
      return {
        kind: 'sample',
        data: {
          source: DEVICE_SOURCE[device] ?? body.source ?? device ?? 'unknown',
          probe: body.probe ?? device,
          rack: normalizeRack(body.rack),
          depth,
          from: num(body.from),
          to: num(body.to),
          lo: num(body.lo),
          hi: num(body.hi),
          at: num(msg.at ?? body.at ?? body.to),
        },
      };
    }
    case 'mount':
      return {
        kind: 'mount',
        data: {
          rack: normalizeRack(body.rack),
          array: body.array ?? body.probe ?? 'P3',
          depths: (body.depths ?? []).map(Number),
          since: num(body.since ?? body.at),
          at: num(msg.at ?? body.since ?? body.at),
          observed: body.observed !== false,
        },
      };
    case 'unmount':
    case 'remove':
      return {
        kind: 'unmount',
        data: {
          rack: normalizeRack(body.rack),
          array: body.array ?? 'P3',
          at: num(body.at ?? msg.at),
          reason: body.reason ?? 'operator-remove',
        },
      };
    case 'door':
      return {
        kind: 'door',
        data: {
          drawer: body.drawer ?? body.rack,
          rack: normalizeRack(body.rack ?? body.drawer),
          state: body.state ?? 'open',
          at: num(body.at ?? msg.at),
        },
      };
    case 'sheet':
      return {
        kind: 'sheet',
        data: {
          sheet: body.sheet ?? body.id ?? 'OC-?',
          rack: normalizeRack(body.rack),
          depths: (body.depths ?? []).map(Number),
          state: body.state ?? 'placed',
          at: num(body.at ?? msg.at),
          note: body.note ?? null,
        },
      };
    case 'arrival':
    case 'inbound':
      return {
        kind: 'receipt',
        data: {
          unit: body.unit ?? body.code,
          rack: normalizeRack(body.rack),
          depths: (body.depths ?? []).map(Number),
          qty: num(body.qty, 1),
          ref: body.ref ?? body.credential ?? null,
          centerConfirmed: body.center !== false && body.centerConfirmed !== false,
          stationConfirmed: body.station !== false && body.stationConfirmed !== false,
          confirmedBy: body.confirmedBy ?? null,
          at: num(body.at ?? msg.at),
        },
      };
    case 'handoff':
      return {
        kind: 'handoff',
        data: {
          unit: body.unit,
          range: (body.range ?? []).map(Number),
          who: body.who ?? null,
          stage: body.stage ?? 'held',
          witness: body.witness !== false,
          credentialId: body.credentialId ?? body.credential ?? null,
          scanAt: body.scanAt ?? null,
          scanner: body.scanner ?? null,
          at: num(body.at ?? msg.at),
        },
      };
    default:
      // 未建模的原始观测也留痕，保证“实际记录”可找回。
      return { kind: 'device-event', data: { rawKind: msg.kind, device, body, at: num(msg.at) } };
  }
}
