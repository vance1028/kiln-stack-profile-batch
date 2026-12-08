// 本地 HTTP 服务：车间端与验收端共用同一套 JSON API。无第三方依赖。
import { createServer } from 'node:http';

const JSON_LIMIT = 1 << 20;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type',
  });
  res.end(payload);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('JSON 解析失败'), { status: 400 }); }
}

const dashboard = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>干燥资格服务 · 现场台账</title>
<style>
:root{--bg:#0f1420;--card:#182033;--line:#2a3650;--fg:#e6ecf8;--muted:#93a1bd;--ok:#3ddc97;--warn:#ffb454;--bad:#ff6b6b;--info:#6cb6ff}
*{box-sizing:border-box}body{margin:0;font:14px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}
header{padding:18px 24px;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:12px;align-items:baseline}
h1{font-size:18px;margin:0}.meta{color:var(--muted);font-size:12px}
main{padding:20px 24px;display:grid;gap:16px;max-width:1280px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.card h2{font-size:15px;margin:0 0 12px}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;white-space:nowrap}
.q{background:rgba(61,220,151,.15);color:var(--ok)}.r{background:rgba(108,182,255,.15);color:var(--info)}
.p{background:rgba(255,180,84,.15);color:var(--warn)}.b{background:rgba(255,107,107,.15);color:var(--bad)}
.m{color:var(--muted)}
details{margin:4px 0}summary{cursor:pointer;color:var(--info)}
code{background:#0c111d;padding:1px 5px;border-radius:4px;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.stat{background:#0c111d;border:1px solid var(--line);border-radius:10px;padding:10px 12px}.stat b{font-size:22px;display:block}
button{background:#24314d;color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:6px 12px;cursor:pointer}
</style></head><body>
<header><h1>多点记录阵列 · 干燥资格服务</h1>
<span class="meta" id="health">连接中…</span>
<button onclick="load()">刷新</button></header>
<main>
<section class="card"><h2>总览</h2><div class="grid" id="stats"></div></section>
<section class="card"><h2>订单 × 试件 × 深度 判定</h2><div id="reqs">加载中…</div></section>
<section class="card"><h2>间歇 / 空档 / 条件范围</h2><div id="gaps"></div></section>
<section class="card"><h2>滞后边界（换位保留）</h2><div id="lag"></div></section>
<section class="card"><h2>领取凭据与扫码</h2><div id="creds"></div></section>
<section class="card"><h2>设备链路</h2><div id="bus"></div></section>
</main>
<script>
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const B={qualified:['q','合格'],released:['r','已办理'],preaccepted:['r','独立已过'],insufficient:['p','跨度不足'],breached:['b','越界'],conditional:['p','条件'],none:['m','无读数']};
async function get(u){const r=await fetch(u);return r.json();}
function badge(s){const [c,t]=B[s]??['m',s];return '<span class="badge '+c+'">'+esc(t)+'</span>';}
async function load(){
 try{
  const h=await get('/api/health');document.getElementById('health').textContent='角色 '+h.role+' · 时钟 t='+h.simNow+' · 配置 '+h.configRevision+' · 台账 '+h.records+' 条 · seq '+h.seq;
  const d=(await get('/api/report')).data;
  const c=d.counts;
  document.getElementById('stats').innerHTML=[['需求项',c.requirements],['合格',c.qualified],['已办理',c.released],['待办',c.pending],['开放补测',c.retestOpen],['最差空档',c.worstGaps]].map(([k,v])=>'<div class="stat"><b>'+v+'</b>'+k+'</div>').join('');
  document.getElementById('reqs').innerHTML='<table><tr><th>订单</th><th>试件/工位</th><th>深度</th><th>状态</th><th>要求/实得(分)</th><th>结论依据</th></tr>'+
   d.requirements.map(r=>'<tr><td>'+esc(r.orderLabel)+'<br><code>'+esc(r.orderId)+'</code></td><td>'+esc(r.unit)+' @ '+esc(r.rack)+'</td><td>'+r.depth+'</td><td>'+badge(r.status)+'</td><td>'+r.requiredMinutes+' / '+(r.bestRun?r.bestRun.observedMinutes:'—')+'</td><td>'+r.rationale.map(x=>'<div class=m>'+esc(x)+'</div>').join('')+'</td></tr>').join('')+'</table>';
  const gaps=d.requirements.flatMap(r=>r.allGaps.map(g=>({r,g}))).filter(x=>x.g.minutes>0);
  document.getElementById('gaps').innerHTML=gaps.length?'<table><tr><th>深度</th><th>区间</th><th>分钟</th><th>分类</th><th>扰动归因</th></tr>'+gaps.map(({r,g})=>'<tr><td>'+r.depth+'</td><td>['+g.start+','+g.end+']</td><td>'+g.minutes+'</td><td><span class="badge '+(g.bridgeable?'q':'b')+'">'+esc(g.classification)+'</span></td><td>'+g.causes.map(x=>esc(x.label)).join('；')||'<span class=m>无</span></td></tr>').join('')+'</table>':'<span class=m>暂无空档</span>';
  document.getElementById('lag').innerHTML=d.lagBoundaries.length?'<table><tr><th>阵列</th><th>工位/深度</th><th>结束点</th><th>滞后范围</th><th>保留边界</th></tr>'+d.lagBoundaries.map(l=>'<tr><td>'+esc(l.array)+'</td><td>'+esc(l.rack)+' D'+l.depth+'</td><td>'+l.endedAt+' ('+esc(l.endReason)+')</td><td>['+l.lagRange+'] 分</td><td>至 '+l.horizon.latest+'<div class=m>'+esc(l.note)+'</div></td></tr>').join('')+'</table>':'<span class=m>暂无换位边界</span>';
  const cr=(await get('/api/credentials')).data;
  document.getElementById('creds').innerHTML=cr.length?cr.map(c=>'<details open><summary><code>'+esc(c.id)+'</code> '+esc(c.orderLabel)+' '+badge(c.status==='scanned'?'released':'qualified')+'</summary><div class=m>配置 '+esc(c.configRevision)+' · 办理 t='+c.at+' · 扫码 '+(c.scans.length?c.scans.map(s=>esc(s.by)+'@'+esc(s.channel)+' t='+s.at).join('；'):'未扫码')+'</div><pre style="white-space:pre-wrap">'+esc(JSON.stringify(c.trace.items.map(i=>({unit:i.unit,depth:i.depth,status:i.status,qualifiedMinutes:i.qualifiedMinutes,gaps:i.gaps.map(g=>g.classification),retests:i.retestIds})),null,2))+'</pre><a href="/api/credentials/'+encodeURIComponent(c.id)+'" target=_blank>完整追溯 JSON</a> · <a href="/api/credentials/'+encodeURIComponent(c.id)+'/verify" target=_blank>验收复核</a></details>').join(''):'<span class=m>暂无凭据</span>';
  const hh=await get('/api/health');
  document.getElementById('bus').innerHTML=hh.bus?'<table><tr><th>设备</th><th>模式</th><th>在线</th><th>代次</th><th>重连</th></tr>'+hh.bus.map(b=>'<tr><td>'+esc(b.device)+'</td><td>'+esc(b.mode)+'</td><td>'+(b.connected?'<span class=badge q>在线</span>':'<span class=badge b>离线</span>')+'</td><td>'+esc(b.boot)+'</td><td>'+b.attempts+'</td></tr>').join('')+'</table>':'<span class=m>本端未连接设备（验收端/纯台账模式）</span>';
 }catch(e){document.getElementById('health').textContent='加载失败：'+e.message;}
}
load();setInterval(load,2000);
</script></body></html>`;

export function createHttpApp(service, { role = 'workshop' } = {}) {
  service.role = role;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (req.method === 'OPTIONS') return sendJson(res, 204, {});
      if (path === '/' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(dashboard);
      }
      if (path === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true, ...service.health() });
      if (path === '/api/report' && req.method === 'GET') {
        const at = url.searchParams.get('at');
        return sendJson(res, 200, { ok: true, data: service.report(at != null ? { asOf: Number(at) } : {}) });
      }
      if (path === '/api/positions' && req.method === 'GET') {
        const report = service.report();
        return sendJson(res, 200, {
          ok: true,
          data: {
            clock: report.asOf,
            arrays: report.timeline.episodes.map((ep) => ({
              array: ep.array, rack: ep.rack, depths: ep.depths,
              since: ep.start, end: Number.isFinite(ep.end) ? ep.end : null,
              state: Number.isFinite(ep.end) ? `ended:${ep.endReason}` : 'placed',
              mountEid: ep.mountEid, observed: ep.observed,
            })),
            doors: report.timeline.doors,
            sheets: report.timeline.sheets,
            lagBoundaries: report.lagBoundaries,
          },
        });
      }
      if (path === '/api/state' && req.method === 'GET') {
        const kind = url.searchParams.get('kind');
        return sendJson(res, 200, { ok: true, data: kind ? service.store.listByKind(kind) : service.store.records });
      }
      if (path === '/api/receipts' && req.method === 'GET') {
        const unit = url.searchParams.get('unit');
        return sendJson(res, 200, { ok: true, data: unit ? service.getReceipt(unit) : service.store.listByKind('receipt') });
      }
      if (path === '/api/retests' && req.method === 'GET') return sendJson(res, 200, { ok: true, data: service.listRetests() });
      if (path === '/api/assignments' && req.method === 'GET') return sendJson(res, 200, { ok: true, data: service.listAssignments() });
      if (path === '/api/credentials' && req.method === 'GET') return sendJson(res, 200, { ok: true, data: service.listCredentials() });

      if (req.method === 'POST' && path === '/api/config') {
        const body = await readJson(req);
        const rec = service.updateConfig(body.patch ?? body.config ?? {}, { at: body.at, reason: body.reason, by: body.by });
        return sendJson(res, 200, { ok: true, data: rec });
      }
      if (req.method === 'POST' && path === '/api/specimens') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, data: service.registerSpecimen(body) });
      }
      if (req.method === 'POST' && path === '/api/orders') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, data: service.createOrder(body) });
      }
      if (req.method === 'POST' && path === '/api/plans/assign') {
        const body = await readJson(req);
        const result = await service.assign(body);
        return sendJson(res, 200, { ok: true, data: result });
      }
      if (req.method === 'POST' && path === '/api/retests/arrange') {
        const body = await readJson(req);
        const result = await service.arrangeRetest(body);
        return sendJson(res, 200, { ok: true, data: result });
      }
      const gapMatch = path.match(/^\/api\/gaps\/([^/]+)\/resolve$/);
      if (req.method === 'POST' && gapMatch) {
        const body = await readJson(req);
        const rec = service.adjudicateGap(decodeURIComponent(gapMatch[1]), body.decision, body);
        return sendJson(res, 200, { ok: true, data: rec });
      }
      if (req.method === 'POST' && path === '/api/credentials') {
        const body = await readJson(req);
        try {
          const cred = service.issueCredential(body);
          return sendJson(res, 201, { ok: true, data: cred });
        } catch (e) {
          if (e.code === 'CREDENTIAL_NOT_READY') return sendJson(res, 409, { ok: false, error: e.message, details: e.details });
          throw e;
        }
      }
      const credMatch = path.match(/^\/api\/credentials\/([^/]+)(\/(scan|verify))?$/);
      if (credMatch && req.method === 'GET' && !credMatch[3]) {
        const cred = service.getCredential(decodeURIComponent(credMatch[1]));
        return cred ? sendJson(res, 200, { ok: true, data: cred }) : sendJson(res, 404, { ok: false, error: '凭据不存在' });
      }
      if (credMatch && req.method === 'GET' && credMatch[3] === 'verify') {
        return sendJson(res, 200, { ok: true, data: service.verifyCredential(decodeURIComponent(credMatch[1])) });
      }
      if (credMatch && req.method === 'POST' && credMatch[3] === 'scan') {
        const body = await readJson(req);
        const result = service.scanCredential(decodeURIComponent(credMatch[1]), body);
        return sendJson(res, 200, { ok: true, data: result });
      }
      if (path === '/api/sync/events' && req.method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? 0);
        return sendJson(res, 200, { ok: true, data: { events: service.store.eventsAfter(after), seq: service.store.seq } });
      }
      if (path === '/api/sync/push' && req.method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, data: service.mergeEvents(body.events ?? []) });
      }
      return sendJson(res, 404, { ok: false, error: `未找到路由 ${req.method} ${path}` });
    } catch (err) {
      return sendJson(res, err.status ?? 500, { ok: false, error: String(err.message ?? err) });
    }
  });
}

export async function startHttp(service, { port = 0, host = '127.0.0.1', role = 'workshop' } = {}) {
  const server = createHttpApp(service, { role });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return {
    server,
    port: address.port,
    host: address.address,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
