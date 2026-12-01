# ctvsig

CTV / 手机 S2S 广告归因信号发射台。给一条曝光接口批量灌假用户信号，每条信号背后是一整户**自相**的虚构设备：IP 落目标国真实住宅段，语言、机型、系统、UA 由该国与机型决定。

身份生成由独立 SDK [`geoidentity`](../geoidentity-sdk) 提供（`file:../geoidentity-sdk` 依赖，本目录内 `lib/sdk.js` 统一入口；未 `npm install` 时自动回退同级源码树）。本仓库零第三方依赖，Node ≥ 18。

```
npm install          # 首次：链接同级 geoidentity SDK
start.cmd            # 或 node server.js，然后开 http://127.0.0.1:8787
```

只监听回环地址。首次启动自带三条 FlickReels 模板（VTA、CTV、CTV-Facebook）。

## 五个能力

1. **按地区作息高并发**：按所在国观看曲线抽当地小时，落进铺开窗口，越接近晚间越密；并发是软上限，单代理另有令牌桶。
2. **关联一致的假用户**：IP/地区/语言/时区/运营商/品牌/型号/系统/UA 出自同一国家包，互相咬合。
3. **映射键**：身份是扁平键表（`ip`/`ua`/`lang`/`platform`/`sub1`/`clickid` …，含 `User-Agent` 等头拼写），模板里写 `{{键}}` 取值。
4. **代理池体检**：拿出口 IP 与国家、判住宅/机房，通的才进轮换；空池时直连发送。
5. **判定与统计**：按模板判据判定，明细含完整请求与返回，面板出成功率、延迟、地区与小时分布。

## FlickReels 模板

`flickreels-vta`、`flickreels-ctv`、`flickreels-ctv-fb` 三条内置，同打 `9hSQ` 曝光口，只有渠道、形态与跨平台标识不同：

- **VTA**（TikTok）：无设备 ID、普通曝光（不带 `af_xplatform`）、mobile UA，12 个键
- **CTV**（TikTok）：`af_xplatform=true` + `af_source_platform`/`af_source_device_category`、电视 UA、不带 `af_model`/`af_os_version`，13 个键
- **CTV-Facebook**：同 CTV 形态，但 `pid`/`c`/`deep_link_value` 走 Facebook 链路（`linkpro-fb` · 2267338），多 `af_xplatform_vt_lookback=72h`，无 `clickid`

三条都是 200 + 正文精确 `OK` 判定；`af_sub1` 每条新生成。B002 的 CTV 同样是概率匹配，无真实电视展示证据时按合成 CTV 处理。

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

`e2e` 起假端点与带德国出口的假代理，离线跑完整链路并断言无跳过。

## 说明

- 出口国家靠 `ipinfo.io`，取不到就只记 IP。
- **身份即时生成、不落盘**：每发一条才按该条所用代理的国家造一份，用完即弃。百万级、五千万级都不写 `identities.json`，内存只留最近 2 万条给面板看。审计靠 `data/ledger.jsonl` 里的 `ip`/`geo`/`label`。
- 明细在 `data/ledger.jsonl`，清空前会备份。账本保留最近 50 万行，超过 62.5 万行才从尾部截断一次；面板统计是内存计数，刷新不读盘。
