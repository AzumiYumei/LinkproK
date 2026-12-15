# geoidentity

**地区自洽的虚假用户信息生成 SDK。** 给一个地区代码，拿回一整套彼此咬合的虚构用户：IP 落在该国真实住宅 ISP 段、语言/时区/城市/邮编/区号同城、设备型号该国在售且与系统外壳配对、UA 与系统版本同源。

零依赖（Node 内置模块），离线可跑，核心逻辑随包自带 26 个国家包。适合测试数据、爬虫/自动化指纹、代理身份固定等场景。

## 安装 / 引入

```js
// 直接引用（本目录即完整 SDK）
const geoId = require('./geoidentity-sdk');

// 或 npm install ./geoidentity-sdk
const geoId = require('geoidentity');
```

## 快速开始

```js
const id = geoId.generate({ country: 'DE' });

id.ip        // '84.140.160.80'   —— 落在 Deutsche Telekom 真实段内
id.isp       // 'Deutsche Telekom'
id.city      // 'Berlin'
id.region    // 'Berlin'          —— 与城市同源，不会出现"柏林+NRW"
id.postal    // '10583'
id.lang      // 'de-DE'
id.tz        // 'Europe/Berlin'
id.ua        // 与该机型实际运行的系统一致的 UA
id.model     // 'UN65TU7000'（电视）或手机型号
```

## 生成

```js
// 指定国家
geoId.generate({ country: 'US' });

// 手机形态（默认是电视 CTV 形态）
geoId.generate({ country: 'US', kind: 'mobile' });

// 指定电视系统外壳：tizen / webos / roku / androidtv / fireos
geoId.generate({ country: 'GB', os: 'androidtv' });

// 可复现（同 seed 同结果）
geoId.generate({ country: 'FR', seed: 42 });

// 绑定真实代理出口：IP 用真实出口，国家随之确定
geoId.generate({ country: 'DE', ip: '88.12.34.56' });

// 声明 IP 来源标记（默认按 ip 自动判 synthetic/real；外部池取址后可标 pool）
geoId.generate({ country: 'US', ip: '73.1.2.3', ipSource: 'pool' });

// 电视设备类别（`category`，喂 `af_source_device_category`）：默认取机型位，可覆盖
geoId.generate({ country: 'US', category: 'tv' });

// 批量
geoId.generateMany(100, { country: 'BR' });

// 代理池分发（每条一条出口）
geoId.generateMany(50, { proxies: [{ ip: '73.1.2.3', geo: 'US' }, { ip: '87.1.2.3', geo: 'DE' }] });

// 大集合流式处理，不攒数组
geoId.generateMany(1e6, { country: 'IN', onRecord: (rec) => doSomething(rec) });

// 收窄随机国家池
geoId.generateMany(20, { only: ['US', 'GB', 'CA'] });
```

## 模板绑定

记录里的每个字段都能用 `{{键}}` 渲染，支持线上 header 拼写、抓包别名与 `|b64` 编码：

```js
const rec = geoId.generate({ country: 'US' });

geoId.resolve(rec, 'ua={{User-Agent}}&ip={{ip}}&l={{lang}}');
// 'ua=Mozilla/5.0 ...&ip=73.140.251.25&l=en-US'

geoId.resolve(rec, '{{ua|b64}}');     // base64
geoId.fill(rec, { a: '{{city}}', b: '{{postal}}' });
// { a: 'New York', b: '10026' }
```

常用别名：`af_ip` `af_ua` `af_lang` `af_model` `af_gps_adid` `af_sub1` `af_clickid`…

```js
geoId.keys()         // 全部可绑定键 + 示例值（供 UI / 表单校验）
geoId.isKey('ua')    // true
```

## 浏览器指纹一致性

`fingerprint` 把同一条记录映射成浏览器端能读到的一致对象（navigator / screen / 时区 / canvas），`injectScript` 给出可直接注入的脚本，让 JS 读到的身份与网络层声明不打架：

```js
const rec = geoId.generate({ country: 'IN' });
const fp = geoId.fingerprint(rec);
fp.navigator.userAgent === rec.ua   // true
fp.timezone === rec.tz              // true

// puppeteer / playwright
await page.evaluateOnNewDocument(geoId.injectScript(rec));
```

## CLI

```bash
node bin/cli.js US                    # 一份美国电视身份（人类可读）
node bin/cli.js DE --mobile -n 5      # 五份德国手机身份
node bin/cli.js --any -n 20 -j        # 按权重混合，JSON 输出
node bin/cli.js JP --seed 42          # 可复现
node bin/cli.js US --os androidtv     # 指定外壳
node bin/cli.js FR --fill '{{city}} {{postal}}'   # 渲染模板
node bin/cli.js --countries           # 列出支持的国家
```

## 支持的国家（26）

US GB CA AU DE FR ES IT NL BR MX AR IN ID PH VN TH TR PL JP KR SA AE EG ZA NG

不在此列的国家可以用 `geoId.data.MARKETS` 自行扩展：往 `src/data.js` 里加一个国家包（语言、城市+时区+邮编样式+区号、机型清单、ISP 段、作息曲线、`CITY_REGION` 映射），所有生成逻辑自动生效。

`ip` 落点由各包的 ISP 段决定；`geoId.prefixes(cc)` 返回该国的段表 `[前缀, 运营商]`，供外部地址池挑段。指定 `ip`（如池地址或真实出口）时，`isp`/`org` 按该 IP 在段表里的最长匹配前缀给出对应运营商。段表随包内置，运行时不联网核对（`scripts/gen-prefixes.js` 是一次性重生成工具）。

## 字段一览

| 类别 | 键 |
|---|---|
| 网络 | `ip` `ip_source` `isp` `org` `mtu` `connect_type` `mac` |
| 地域 | `geo` `lang` `tz` `offset` `gmt` `city` `region` `postal` `area_code` `lat` `lng` |
| 设备 | `brand` `model` `platform` `os` `os_version` `category` `screen` `dpr` `display` `device_id` `gaid` `idfv` `carrier` |
| 应用/标记 | `app_version` `sdk_version` `sub1` `clickid` `household_id` |
| 元数据 | `id`（recipeId）`label` `created_at` |

`ip_source`：`synthetic`（段内合成）/ `real`（传入的真实出口）/ `enum`（枚举模式）/ `pool`（外部池取址时用 `ipSource: 'pool'` 覆盖）。传入 `ip` 时，`isp`/`org` 取该 IP 所在前缀（最长匹配）对应的运营商，不再随机抽一个 ISP。`category` 是 AF 的 `af_source_device_category`：电视默认 `tv`，手机恒 `mobile_phone`（可覆盖电视值）。

## 自测

```bash
npm test        # 或 node test/test.js
```

18 项断言，覆盖全部国家包的自洽性（语言/时区/城市/州/ISP/型号-外壳配对）、IP 段约束与指定 IP 的 ISP 对齐、夏令时偏移、邮编样式、UA 与版本字段一致性、电视/手机语义字段（平台映射、`category`、gaid/idfv、display/dpr）、`ipSource` 覆盖与段表导出、种子复现、绑定解析与输入校验。

## 设计约定

- **自洽优先**：所有字段由单一国家包派生，宁可在边界情况下报错，也不回退到通用的 `en` + `UTC`。
- **同源生成**：UA 与 `os_version`、城市与 `region`、ISP 段与 `isp` 名均出自同一抽取，杜绝跨字段矛盾。
- **零依赖、不联网**：除 `crypto`/内置模块外无依赖；IP 不查库，直接按 ISP 段合成。
- **无副作用**：纯函数生成，不落盘、不共享状态，可并发调用。
