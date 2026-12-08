// 现场设备总线：按 docs/device.md 的三种分帧模式连接台架替身（也兼容真实设备）。
// 负责 hello/listen、history 补读、代次(boot/position)去重、断线重连与请求回执匹配。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { frame, consume } from '../tools/bench.mjs';

const HOST = '127.0.0.1';

export class ReplyLost extends Error {
  constructor(device, id) {
    super(`设备 ${device} 丢失请求回执 ${id}`);
    this.code = 'REPLY_LOST';
  }
}

export class DeviceBus {
  /**
   * @param {Record<string,{port:number,mode?:string}>} addresses
   * @param {Array<[string,string,number]>} devices fixture.devices
   * @param {{onMessage?:(msg:object)=>void, onStatus?:(status:object)=>void}} handlers
   */
  constructor(addresses, devices, handlers = {}, options = {}) {
    this.addresses = addresses;
    this.modes = new Map((devices ?? []).map(([id, mode]) => [id, mode]));
    this.handlers = handlers;
    this.host = options.host ?? HOST;
    this.links = new Map();
    this.pending = new Map();
    this.seq = 0;
    this.stopped = false;
    this.resubTimer = null;
  }

  async start() {
    for (const [id, addr] of Object.entries(this.addresses)) {
      const mode = addr.mode ?? this.modes.get(id) ?? 'line';
      this.connect(id, { ...addr, mode });
    }
    // UDP 无连接：周期性重发 listen，覆盖重启清空订阅等情况。
    this.resubTimer = setInterval(() => {
      if (this.stopped) return;
      for (const [id, link] of this.links) {
        if (link.mode === 'udp' && link.socket) {
          try { this.writeRaw(id, { op: 'listen' }); } catch { /* 下轮重试 */ }
        }
      }
    }, 1000);
    this.resubTimer.unref?.();
    // 给各链路一点握手时间（测试可用 waitReady）。
    await Promise.allSettled([...this.links.values()].map((l) => l.ready));
  }

  status() {
    return [...this.links.entries()].map(([id, l]) => ({
      device: id, mode: l.mode, connected: l.connected, boot: l.boot ?? null,
      attempts: l.attempts, ready: l.readyResolved,
    }));
  }

  waitReady(timeout = 3000) {
    const deadline = Date.now() + timeout;
    return new Promise((resolve) => {
      const tick = () => {
        const all = [...this.links.values()].every((l) => l.readyResolved);
        if (all || Date.now() > deadline) resolve(this.status());
        else setTimeout(tick, 20);
      };
      tick();
    });
  }

  _nextId(prefix) {
    this.seq += 1;
    return `${prefix}-${this.seq}-${Math.random().toString(36).slice(2, 8)}`;
  }

  connect(id, addr) {
    if (this.stopped) return;
    const mode = addr.mode ?? this.modes.get(id) ?? 'line';
    const existing = this.links.get(id);
    if (existing && existing.connecting) return;
    const link = {
      id, mode, port: addr.port, host: addr.host ?? this.host,
      socket: null, connected: false, connecting: true, boot: existing?.boot ?? null,
      cursor: existing?.cursor ?? { boot: null, position: 0 },
      attempts: existing?.attempts ?? 0, readyResolved: false,
      ready: null, readyResolve: null, reconnectTimer: null,
    };
    link.ready = new Promise((resolve) => { link.readyResolve = resolve; });
    this.links.set(id, link);

    const markReady = () => {
      link.connecting = false;
      link.connected = true;
      link.readyResolved = true;
      link.readyResolve?.();
      this.handlers.onStatus?.({ device: id, status: 'online', at: null });
    };

    const handleMessage = (msg) => this._onMessage(id, msg);

    if (mode === 'udp') {
      const socket = createSocket('udp4');
      link.socket = socket;
      const decode = consume('udp', handleMessage);
      socket.on('message', (packet) => {
        try { decode(packet); } catch { /* 忽略非法数据报 */ }
      });
      socket.on('error', () => {});
      socket.bind(0, this.host, () => {
        link.connected = true;
        this._handshake(id, link, markReady);
      });
      return;
    }

    const socket = createConnection({ port: link.port, host: link.host });
    link.socket = socket;
    const decode = consume(mode, handleMessage);
    socket.on('data', (block) => {
      try { decode(block); } catch { socket.destroy(); }
    });
    socket.on('connect', () => this._handshake(id, link, markReady));
    socket.on('error', () => { /* close 事件统一处理 */ });
    socket.on('close', () => {
      if (this.stopped) return; // stop() 主动销毁：不再产生状态/重连/台账写入
      link.connected = false;
      link.connecting = false;
      link.readyResolved = false;
      this._rejectPending(id, new ReplyLost(id, 'connection-closed'));
      this.handlers.onStatus?.({ device: id, status: 'offline', at: null });
      this._scheduleReconnect(id, addr, link);
    });
  }

  _scheduleReconnect(id, addr, link) {
    if (this.stopped) return;
    clearTimeout(link.reconnectTimer);
    link.attempts += 1;
    const delay = Math.min(200 * 2 ** Math.min(link.attempts, 4), 2000);
    link.reconnectTimer = setTimeout(() => {
      this.connect(id, addr);
    }, delay);
    link.reconnectTimer.unref?.();
  }

  _writeRaw(id, message) {
    const link = this.links.get(id);
    if (!link?.socket) throw new Error(`设备 ${id} 未连接`);
    const payload = frame(message, link.mode);
    if (link.mode === 'udp') link.socket.send(payload, link.port, link.host);
    else link.socket.write(payload);
  }

  _handshake(id, link, markReady) {
    const helloId = this._nextId('hello');
    const op = link.mode === 'udp' ? 'listen' : 'hello';
    const timer = setTimeout(() => {
      this.pending.delete(helloId);
      // 握手超时也尝试继续（推送仍可能到达），并安排重连。
      markReady();
      this._fetchHistory(id);
    }, 2000);
    this.pending.set(helloId, {
      device: id,
      resolve: (msg) => {
        clearTimeout(timer);
        if (msg?.boot != null) link.boot = msg.boot;
        if (link.cursor.boot !== link.boot) link.cursor = { boot: link.boot, position: 0 };
        markReady();
        this._fetchHistory(id);
      },
      reject: () => { clearTimeout(timer); },
      kind: 'hello',
    });
    this._writeRaw(id, { id: helloId, op });
  }

  _fetchHistory(id) {
    const link = this.links.get(id);
    if (!link) return;
    const after = link.cursor.boot === link.boot ? link.cursor.position : 0;
    const reqId = this._nextId('hist');
    const timer = setTimeout(() => this.pending.delete(reqId), 3000);
    this.pending.set(reqId, {
      device: id,
      resolve: (msg) => {
        clearTimeout(timer);
        if (msg?.boot != null) link.boot = msg.boot;
        if (msg.gap) this.handlers.onStatus?.({ device: id, status: 'history-gap', detail: { gap: true, after }, at: null });
        for (const ev of msg.events ?? []) this._dispatchEvent(id, ev);
      },
      reject: () => clearTimeout(timer),
      kind: 'history',
    });
    try {
      this._writeRaw(id, { id: reqId, op: 'history', after });
    } catch {
      clearTimeout(timer);
      this.pending.delete(reqId);
    }
  }

  /** 发送业务命令并等待设备 received 回执；可复用同一 id 做幂等重试。 */
  send(id, command, { timeout = 4000 } = {}) {
    const reqId = command.id ?? this._nextId('req');
    const message = { ...command, id: reqId };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`设备 ${id} 请求超时: ${command.op}`));
      }, timeout);
      this.pending.set(reqId, {
        device: id,
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        reject: (err) => { clearTimeout(timer); reject(err); },
        kind: 'command',
      });
      try {
        this._writeRaw(id, message);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err);
      }
    });
  }

  _rejectPending(deviceId, err) {
    for (const [reqId, p] of [...this.pending]) {
      if (p.device === deviceId && p.kind === 'command') {
        this.pending.delete(reqId);
        p.reject(err);
      }
    }
  }

  _dispatchEvent(id, msg) {
    const link = this.links.get(id);
    if (link && msg?.boot != null) link.boot = msg.boot;
    if (link && Number.isInteger(msg?.position)) {
      if (link.cursor.boot !== msg.boot) link.cursor = { boot: msg.boot, position: msg.position };
      else link.cursor.position = Math.max(link.cursor.position, msg.position);
    }
    this.handlers.onMessage?.(msg);
  }

  _onMessage(id, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      if (msg.type === 'received' || msg.type === 'hello' || msg.type === 'history') {
        this.pending.delete(msg.id);
        p.resolve?.(msg);
        // history 的事件在 _fetchHistory 的 resolve 中分发；hello 无事件。
        return;
      }
    }
    if (msg.type === 'history') {
      this._fetchHistory(); // 不应发生：history 总带匹配 id
      return;
    }
    if (msg.kind) this._dispatchEvent(id, msg);
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.resubTimer);
    for (const [id, link] of this.links) {
      clearTimeout(link.reconnectTimer);
      try {
        if (link.mode === 'udp') await new Promise((resolve) => link.socket?.close?.(resolve) ?? resolve());
        else link.socket?.destroy();
      } catch { /* 关闭即可 */ }
      link.readyResolve?.();
    }
    for (const [, p] of this.pending) p.reject?.(new Error('bus stopped'));
    this.pending.clear();
    this.links.clear();
  }
}

/** 控制端 JSON 行客户端（tools/bench.mjs 的 controller）。 */
export class ControlClient {
  constructor(port, host = HOST) {
    this.port = port;
    this.host = host;
    this.socket = null;
    this.queue = [];
    this.waiters = [];
    this.chain = Promise.resolve();
  }

  async connect() {
    this.socket = createConnection({ port: this.port, host: this.host });
    await once(this.socket, 'connect');
    const decode = consume('line', (msg) => {
      this.queue.push(msg);
      const w = this.waiters.shift();
      w?.();
    });
    this.socket.on('data', decode);
    this.socket.on('error', () => {});
    return this;
  }

  _next(timeout = 5000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        reject(new Error('控制端应答超时'));
      }, timeout);
      const wake = () => { clearTimeout(timer); resolve(this.queue.shift()); };
      this.waiters.push(wake);
    });
  }

  /** 串行发送一条控制命令并读取对应应答（控制端每条命令恰好一条应答）。 */
  call(message) {
    const run = this.chain.then(async () => {
      this.socket.write(frame(message, 'line'));
      const reply = await this._next();
      if (reply?.error) throw new Error(`${message.op}: ${reply.error}`);
      return reply;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  close() {
    this.socket?.destroy();
  }
}
