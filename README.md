# 可移动温度记录阵列的实际采集与通风验收

本地台架供多传感端读数与姿态联调。现场参数、端口列表和合成来件在 `fixtures/station.json`，
业务订单/工位映射/遮挡片在 `fixtures/site.json`；第二幕“下一次办理”使用
`fixtures/station-new.json` + `fixtures/site-new.json`（新试件 C1、新增 `occlusion`
遮挡片设备、更紧阈值）。通信与控制见 [设备通讯](docs/device.md)，资格判定与调度口径见
[干燥资格规则](docs/qualification.md)。

使用 Node.js 22.14.0，项目没有第三方依赖。

## 运行

```bash
npm test            # node --test：协议解码、引擎规则、HTTP/总线/断连恢复、完整两幕（17 个测试）
npm run scenario    # 端到端两幕联调：真实回环报文 + 车间/验收双端 + 54 项不变量断言 + 中文交接报告
npm start           # 启动资格服务并自动拉起台架：http://127.0.0.1:8200 （仪表盘 + JSON API）
npm run bench       # 仅启动设备替身/控制端，打印各设备与 controller 端口地址
```

`npm run scenario` 会在 `data/scenario/run-<时间戳>/` 下保留车间端/验收端的
`ledger.jsonl` 与 `report.json`（`data/` 已 gitignore）。场景约 4 秒跑完，
覆盖题目全部关键口径：两排订单的分段交付、两种阵列归属策略的时间账、
暖机/温区/空档/热滞后、阈值变更补测、开门扰动重新计时、遮挡片、新试件来件找回、
双端失联与重启同步、新领取凭据的全链追溯与扫码确认。

也可以分两个进程联调：先 `node tools/bench.mjs fixtures/station.json > /tmp/bench-addr.json`
（首行是含 controller 与各设备端口的地址 JSON），再
`node src/server.mjs --addresses /tmp/bench-addr.json --port 8200`；
`npm start` 则用 `--with-bench` 自动完成这两步。

手工驱动一个已运行的台架控制端：

```bash
node tools/control.mjs data/local/bench-addresses.json '{"op":"advance","to":18}'
node tools/control.mjs <controllerPort> '{"op":"requests"}'
```

## 服务结构

```
src/
  domain.mjs    配置归一化（fixture.parameters 为数值来源）、工位/深度规范化
  engine.mjs    纯判定引擎：置架 episode、门/遮挡/扰动时间线、空档三分类、
                温区/暖机/通道有效性、重叠顶层检测、深度滞后边界、保留/重计结论
  planner.mjs  阵列行程时间账（摆放+暖机+读数跨度 vs 下架/截止/窗口）与双策略比较
  store.mjs     append-only JSONL 台账 + 内存回放 + 按 eid 幂等合并
  ingest.mjs    设备报文 → 领域记录（sample/mount/door/sheet/arrival/handoff…）
  bus.mjs       line/binary/UDP 设备总线：hello/listen、history 补读、
                boot/position 去重、断线重连、请求回执与丢回执重试
  control.mjs?  （ControlClient 在 bus.mjs 内）台架控制端 JSON 行客户端
  service.mjs   KilnService：编排、补测任务、分配下发、凭据签发/扫码/复核、双端同步
  http.mjs      零依赖 HTTP JSON API + 实时仪表盘
  server.mjs    CLI 入口（--with-bench / --role workshop|acceptance / --sync-from）
  scenario.mjs 两幕端到端脚本与断言（tools/scenario.mjs 与 test/scenario.test.mjs 共用）
tools/
  bench.mjs     既有现场替身（四种分帧设备 + 控制端）
  scenario.mjs  场景 CLI
  control.mjs   控制端手工命令 CLI
fixtures/       station.json / station-new.json（合成现场）与 site*.json（业务配置）
test/           bench.test.mjs（既有协议测试）+ engine/service/scenario 测试
docs/           device.md（设备协议）、qualification.md（资格规则与现场资料说明）
```

## HTTP API（默认 127.0.0.1:8200）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /` | 操作仪表盘（2s 轮询判定/空档/滞后/凭据/链路） |
| `GET /api/health` | 角色、时钟、配置修订、台账 seq、设备链路状态 |
| `GET /api/report?at=<分钟>` | 完整资格报告：需求判定、run、空档、重叠、滞后边界、计数 |
| `GET /api/positions` | 阵列置架/移出 episode、门与遮挡片状态、各深度滞后边界 |
| `GET /api/state?kind=<kind>` | 台账原始记录（config/order/receipt/mount/sample/…） |
| `GET /api/receipts?unit=A3` | 中心/各站确认的实物来件找回 |
| `POST /api/specimens` | 接入新试件 `{unit,rack,depths,ref,centerConfirmed,stationConfirmed}` |
| `POST /api/orders` | 新建订单 `{id,units,rack,requiredDepths,acceptsSegmented,pickupAt,cutoff}` |
| `POST /api/config` | 阈值/间隙等配置变更 `{patch,at,reason}`，生成新修订并触发补测 |
| `POST /api/plans/assign` | 按策略实际安排阵列 `{policy:'next-priority'|'old-priority',at}`，下发真实设备请求 |
| `GET /api/assignments` / `GET /api/retests` | 置架安排（含计划↔真实 mount 闭合）与补测任务链 |
| `POST /api/retests/arrange` | 为补测任务安排一次新的读数跨度 |
| `POST /api/gaps/:id/resolve` | 凭现场资料裁定空档 `{decision:'missing-readings'|'worst-gap',reason,by}` |
| `POST /api/credentials` | 签发领取凭据；含未合格深度时返回 409 与阻断明细（绝不硬出） |
| `GET /api/credentials` / `GET /api/credentials/:id` | 凭据列表 / 同一张凭据的深度·范围·间歇·重测·置架·扫码全追溯 |
| `POST /api/credentials/:id/scan` | 验收端登记领用方扫码（扫码枪替身推送也会自动关联） |
| `GET /api/credentials/:id/verify` | 验收端按台账独立复核（深度一致/跨度/空档/重测/扫码） |
| `GET /api/sync/events?after=<seq>` / `POST /api/sync/push` | 车间↔验收台账同步（eid 幂等） |

验收端可独立启动并周期拉取车间端：

```bash
node src/server.mjs --role acceptance --port 8201 --data data/acceptance \
  --site fixtures/site.json --sync-from http://127.0.0.1:8200
```

## 关键不变量

- 严格按物理深度判定；重叠的顶层双样本只互证 0 层，不跨层冒充独立监测。
- 暖机段、未启用通道的扫描值不能单独闭合合格跨度。
- 短干净断头可桥接；叠加开门/换位/重启或超过 `allowGap` 的空档按最差空档切断并重计时。
- 阵列实际换位后保留旧深度的 `depthLagMins` 滞后边界，新层测温不抹掉旧层暴露。
- 已办理（凭据或带见证交接）的 `(试件,深度)` 永久冻结当时区间与阵列，后续事件不回退批次。
- 两份订单不会被同时写成完成：调度用同一工位的摆放/暖机/读数跨度与下架时点解释取舍；
  被让出方只办理独立已有的实物验收，余段重新计时。
