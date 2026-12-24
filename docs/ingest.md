# 数据摄入

两条入口,都不需要任何第三方账号。鉴权都是 **Bearer `HEALTH_IMPORT_TOKEN`**(或管理端会话 cookie;管理后台转发过来的请求用 `PR_ADMIN_TOKEN`)。

## 健康数据 — `POST /api/health/daily`

睡眠 / HRV / 静息心率 / 步数 / 环境音量。典型用法是 iOS「快捷指令」每天早上起床后自动上报。

按 `(date, source)` 幂等 upsert;`date` 省略时按 Asia/Shanghai 取今天。**落库即非阻塞触发当天的晨间反思。**

### 形状 A:上报原始睡眠分段(推荐)

服务端 `deriveSleep` 自己派生聚合值,还能识别白天小睡、剔除过期数据(手表没戴时快捷指令会重复上报旧睡眠)。

```jsonc
{
  "date": "2026-07-24",              // 可选,YYYY-MM-DD,省略 = 今天(CST)
  "source": "apple_health",          // 可选,与 date 组成幂等键
  "sleepSegments": [                 // 或 sleepSegmentsText:每行 "阶段|开始|结束|时长"
    { "stage": "core", "start": "2026-07-23T23:10:00+08:00", "end": "2026-07-24T06:40:00+08:00" }
  ],
  "napSegments": [],                 // 可选,白天小睡
  "hrv": 62,
  "restingHr": 48,
  "steps": 8213,
  "audioAvgDb": 41,                  // 可选,环境音量
  "audioMaxDb": 78
}
```

### 形状 B:直接上报聚合值

调用端自己算好了就用这个。

```jsonc
{
  "date": "2026-07-24",
  "sleepMinutes": 450,
  "deepSleepMinutes": 95,
  "remSleepMinutes": 110,
  "hrv": 62,
  "restingHr": 48,
  "steps": 8213,
  "payload": { }                     // 可选,原始事实存档
}
```

> 睡眠过期保护:若最近一次醒来距今超过 20 小时(通常是没戴表),睡眠摘要会被置空而不是把旧数据当昨晚,
> 前一晚还有、昨晚断了时,反思最多顺口问一次是不是没戴表;一直没有睡眠数据则视为平时不戴表睡觉,
> 不再提睡眠和手表,只聊运动和步数,哪天戴了会自动恢复。

### 认哪些格式

快捷指令拼出来的是「给人看的文本」,格式跟着手机语言走,所以下面这些都认,不必在手机上先转换:

| 内容 | 认得的写法 |
|---|---|
| 睡眠阶段 | `Core` / `Deep` / `REM` / `Awake` / `In Bed`,或 核心睡眠 / 深度睡眠 / 快速动眼睡眠 / 清醒 / 卧床 |
| 时间 | ISO、`2026年12月22日 下午11:10`、`2026/12/22 23:10`、`Dec 22, 2026 at 11:10 PM`;没写时区按 Asia/Shanghai |
| 时长 | 秒数、`1:30:00`、`1小时30分钟` |
| 数值 | `62`、`62 毫秒`、`7,213 步`;一个字段里有多个数字(没做汇总)时不猜,算认不出 |

### 返回什么

每种结果都带一句中文 `message`,**在快捷指令最后显示它**,当场就知道这次有没有成功:

| 状态 | 含义 |
|---|---|
| `200` | 至少收到一项,已保存。`message` 列出收到了什么、缺什么、什么认不出 |
| `400` | 请求体不是 JSON 对象,或 `date` 不合法 |
| `401` | 密钥不对,`message` 说明请求头该怎么写 |
| `422` | 一项可用的读数都没有,**不保存**。最常见的原因是手机锁着屏,快捷指令读不到「健康」 |

同一天可以分几次上报:后一次没带的项不会清掉前一次的值。

### 在 iPhone 上配置

1. 「获取 URL 内容」:地址 `https://<你的域名>/api/health/daily`,方法 `POST`,请求体 `JSON`。
2. 头部加一行:键 `Authorization`,值 `Bearer <HEALTH_IMPORT_TOKEN>`(`Bearer` 和密钥之间有一个空格)。
3. 后面接「获取词典值」取 `message`,再接「显示通知」。
4. 自动化的触发时机选**解锁之后**才会发生的,比如早上第一次打开某个 App;定时触发时手机多半锁着屏,读到的是空。

### 聊天里的「同步身体数据」按钮

身体数据只在手机的「健康」里,服务器没法主动去拉。问到睡眠、步数、恢复,而今天还没收到上报时,聊天页会在
那条回复下面给一个按钮:

- **iPhone / iPad**:点一下打开快捷指令,跑完切回来,页面自己发现数据到了,显示「已收到:睡眠、步数」和「再问一次」。
- **电脑**:浏览器打不开手机上的快捷指令,只提示去 iPhone 上运行。

快捷指令默认叫 `RunPaceFlow健康上报`,手机上改了名就把 `HEALTH_SHORTCUT_NAME` 设成一样的。

## 活动数据 — `POST /api/activities/import`

没有 Keep / Strava 时的默认通路。喂 `RawActivity`:单个对象、数组,或 `{ "activities": [...] }`。

按 `(source, id)` 去重后写入,有 GPX 就解析出每公里明细,没有就按均速生成。

```jsonc
{
  "id": "run-2026-07-24",                     // 必填,数据源内唯一(幂等键)
  "source": "manual",                         // 必填,来源标识
  "startTime": "2026-07-24T06:30:00+08:00",   // 必填,ISO 字符串或 epoch 毫秒
  "type": "running",                          // running|cycling|walking|swimming|other,默认 running
  "distance": 10230,                          // 米
  "duration": 3180,                           // 秒
  "title": "晨跑",                            // 可选
  "raceName": "",                             // 可选,明确的赛事名称;没有则不填
  "isIndoor": false,                          // 可选
  "gpxData": "<gpx>…</gpx>",                  // 可选,提供则解析轨迹并生成 split
  "averagePace": 311,                         // 可选,秒/公里
  "bestPace": 288,
  "elevationGain": 42,                        // 可选,米
  "averageHeartRate": 152,
  "maxHeartRate": 171,
  "calories": 640
}
```

返回 `{ imported, updated, skipped, errors? }`。同一条活动重导入时，若补充了 `raceName`，会更新赛事名称并计入 `updated`，不会重复创建活动。比赛成绩保留在活动库中，PR 可按赛事和日期查询；长期记忆只保存备赛目标等用户事实。

## 自动同步

本进程**不直连 Keep/Strava**。直采数据源是 [runPaceFlow-admin](https://github.com/priority3/runPaceFlow-admin)
的职责:它每小时增量拉一次并写 `activities` 表,把 `DATABASE_URL` 指向同一个库,这里读到的就是它同步的结果。

Reason: 同步要处理凭据轮换、分运动类型的增量游标、跨源判重、赛事匹配这些数据平面的事,
和本进程「记忆 / 复盘 / 对话」的职责是两回事;两边各留一套只会漂移(历史上确实漂过)。
只想要一个纯 agent、不想跑 admin 的话,用上面的通用导入接口自己喂即可。

新活动无论从哪条路进来,都会自动生成复盘;只有近 24 小时完成的活动才会推送通知,历史回填静默入库。

### 富化开关

两个默认关闭的增强,按需打开:

- `ENRICH_WEATHER=1` — 用 open-meteo(免 key)补活动当时的天气
- `ENRICH_RACE_MATCH=1` — 赛事名匹配。**standalone 未打包匹配器**(依赖 Playwright),置开仅告警
