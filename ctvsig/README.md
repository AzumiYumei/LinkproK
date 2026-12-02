# ctvsig

CTV / 手机 S2S 广告归因信号发射台。给一条曝光接口批量灌假用户信号，每条信号背后是一整户**自相**的虚构设备：IP 落目标国真实住宅段，语言、机型、系统、UA 由该国与机型决定。

身份生成由独立 SDK [`geoidentity`](../geoidentity-sdk) 提供（`file:../geoidentity-sdk` 依赖，本目录内 `lib/sdk.js` 统一入口；未 `npm install` 时自动回退同级源码树）。本仓库零第三方依赖，Node ≥ 18。

```
npm install          # 首次：链接同级 geoidentity SDK
start.cmd            # 或 node server.js，然后开 http://127.0.0.1:8787
```

只监听回环地址。首次启动自带四条 FlickReels 模板（VTA、CTV、CTV-Facebook、CTV-YouTube）。

## 交互模型

一切以**任务**为单位：

1. **多任务并存**：发射页可以同时开多条任务，每条任务拥有自己的模板、地区、数量、并发、记录模式、窗口与曲线。进行中的任务各有实时卡片（计数、曲线位置、信号流），互不影响；服务重启后任务记录保留，运行中的任务标记为「已中断」。
2. **可保存的发射曲线**：曲线页拖画 24 段密度（横轴＝任务窗口 0→100%），可保存命名、复用、覆盖更新。任务创建时**快照**所用曲线，之后改曲线或删曲线都不影响已建任务；任务自带「计划/实际柱形 + 当前窗口位置竖线」，能看到信号正处在窗口的哪个位置。也可选内置的「按当地作息」曲线（按涉入国家当地观看时段加权）。窗口填 0 表示尽快发、不铺开。
3. **任务即统计单位**：统计页按任务列表展示成功/失败/异常/成功率，点「详情」进入单任务面板：KPI、曲线位置、当地小时分布、按地区明细，以及**附着在该任务下的明细表**（含完整请求与返回）。任务明细支持状态过滤、分页、单任务清空与整任务删除。
4. **明细归属任务**：全局明细页已移除。运行中的任务明细直接来自本会话（含未落盘行），保持该任务最近 2000 行；已结束任务的明细从磁盘按任务读取（超长任务保留最近 2 万行，行数上限沿用账本截断策略）。
5. **无代理池**：发送经由本机直连，不再有代理导入/体检/轮换。

## 记录模式

任务创建时可选三种记录策略，控制明细账本的体积：

| 模式 | 行为 | 适用 |
|---|---|---|
| `all` 记录全部信号 | 每条都写 `data/ledger.jsonl` | 调试、对账 |
| `fail` 仅记录失败信号 | 只有判失败/异常的写盘，成功的只在内存 | 长期跑量 |
| `none` 不记录 | 全部不写盘，只统计 | 大批量压测 |

无论哪种模式，任务会话内统计、任务明细（运行中）都完整可见；未落盘的行标 `persisted:false`（明细里注「未落盘」），服务重启后只保留落盘行。模板页的「实发一次」探针不受任务记录模式影响，始终落盘。

## FlickReels 模板

`flickreels-vta`、`flickreels-ctv`、`flickreels-ctv-fb`、`flickreels-ctv-yt` 四条内置，同打 `9hSQ` 曝光口，只有渠道、形态与跨平台标识不同：

- **VTA**（TikTok）：无设备 ID、普通曝光（不带 `af_xplatform`）、mobile UA，12 个键
- **CTV**（TikTok）：`af_xplatform=true` + `af_source_platform`/`af_source_device_category`、电视 UA、不带 `af_model`/`af_os_version`，13 个键
- **CTV-Facebook**：同 CTV 形态，但 `pid`/`c`/`deep_link_value` 走 Facebook 链路（`linkpro-fb` · 2267338），多 `af_xplatform_vt_lookback=72h`，无 `clickid`
- **CTV-YouTube**：同 CTV-Facebook 形态，走 YouTube 链路（`linkpro-yt` · 2268959），同样多 `af_xplatform_vt_lookback=72h`，无 `clickid`

四条都是 200 + 正文精确 `OK` 判定；`af_sub1` 每条新生成。B002 的 CTV 同样是概率匹配，无真实电视展示证据时按合成 CTV 处理。

注意事项：

- 正文出现 CloudFront Error 时即使 200 也算没发出去，看正文而非只看状态码。
- 每条信号的 `af_sub1`、`clickid` 唯一，别复用已消费的。

## 字段

| 类别 | 键 |
|---|---|
| 网络 | `ip` `ip_source` `isp` `org` `mtu` `connect_type` `mac` |
| 地域 | `geo` `lang` `tz` `offset` `gmt` `city` `region` `postal` `area_code` `lat` `lng` |
| 设备 | `brand` `model` `platform` `platform_header` `os` `os_version` `screen` `dpr` `display` `device_id` `gaid` `idfv` `carrier` |
| 应用/标记 | `app_version` `sdk_version` `sub1` `clickid` `household_id` |

字段全集、边界与语义都在 SDK 的 [README](../geoidentity-sdk/README.md) 里；面板「绑定字段」抽屉即由 SDK 的键目录实时生成。

`{{User-Agent}}` 这类头名可直接绑定，`{{键|b64}}` 做 base64。

## 自测

```
npm test
```

`e2e` 起假端点与临时 API，离线驱动完整 HTTP 面：保存曲线 → 存模板 → 探针 → 同时开两条任务并断言并存 → 任务详情统计与明细隔离 → 记录模式 → 清空/删除任务。全程不发真实业务信号。

## 数据文件

| 文件 | 内容 |
|---|---|
| `data/templates.json` | 信号模板 |
| `data/curves.json` | 保存的发射曲线 |
| `data/runs.json` | 任务记录（最近 500 条） |
| `data/ledger.jsonl` | 信号明细账本（按任务过滤读取） |

## 说明

- **身份即时生成、不落盘**：每发一条才造一份，用完即弃；内存只留最近 2 万条给面板看。审计靠 `data/ledger.jsonl` 里的 `ip`/`geo`/`label`。
- 账本保留最近 50 万行，超过 62.5 万行才从尾部截断一次；trim 后任务磁盘视图缓存失效、按需重扫。运行中任务的明细保持本任务最近 2000 行（被修剪时详情页会提示，统计计数不受影响）；已结束任务的明细从磁盘读取，最多列出最近 2 万行（统计计数同样不受影响）。
- 曲线权重只决定**窗口内的相对密度**；每个任务按其快照的曲线铺开槽位，实际发车时点还受并发与重试影响。
- 作息曲线的数据源：`geoidentity-sdk` 各国包的 `hours`（24 项观看权重），时区用各包的 `cities[].tz`；`localHourOf` 用 `Intl` 按真实时区（含夏令时）换算，未知时区回退 `TZ_OFFSET_MIN` 固定偏移，再退 UTC。身份卡上声明的 `offset`/`gmt` 是 SDK 表里的固定偏移（标准时），夏令时期间按它推算的当地时会比 `localHour` 差一小时；面板与账本的小时统计一律以 `localHour` 为准，此差异属已知口径。
