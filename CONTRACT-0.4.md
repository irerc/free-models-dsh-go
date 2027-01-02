# 0.4.0 共享契约（并行单元必须遵守）

仓库：`/sdcard/DSHA 工作区/反代/DSH-Go适配/free-models-dsh-go/`

0.4.0 的主题是**多区域通道（WorkBuddy 国内 / 国际）独立可见 + 网关端口兜底 + 面板动作收敛**。本文只记录 0.4 相对 0.3 的**接口变化、兼容性约束、文件所有权与文案红线**；0.3 已有的全部契约（网关管理 API、`probeChannel` 顶层字段、`login:start` / `login:poll` 两步走等）继续有效，见 `CONTRACT-0.3.md`。

## 1. 文件所有权（同一时刻只有一个单元写某文件）

| 文件 | 负责人 |
|---|---|
| `lib/channels.js` | U1 |
| `lib/index.js` | U2 |
| `lib/settings-data.js` | U3 |
| `test/*.test.mjs` | U4 |
| `README.md`、`CONTRACT-0.4.md`、`package.json` | U5 |
| `patches/*` | U6–U8 |
| 计划与发布（`.work/plan-0.4.0.md`、git 提交、`npm pack`） | lead |

不要碰别人的文件；需要别人改的，通过最终报告说明，由 lead 合并。

## 2. `lib/channels.js` 导出（U1，已实现）

新增导出（旧导出全部保留）：

| 导出 | 形状 / 语义 |
|---|---|
| `REGION_LABELS` | `{ cn: {zh:'国内', en:'CN'}, global: {zh:'国际', en:'Global'}, 'qoder-cn': {...}, qoder: {...} }` |
| `regionLabelOf(region, locale = 'zh')` | 区域显示名；`locale` 以 `en` 开头时返回英文，未知 region 原样回显，不抛 |
| `isValidRegion(def, region)` | 该 region 是否在 `def.regions` 里（用于拒绝非法 region；不抛） |
| `gatewayBase()` | 返回 `http://127.0.0.1:<port>`，端口优先级见下 |

**端口兜底顺序**（`gatewayBase()` / `configuredGatewayPort()`）：

1. 环境变量 `FMG_PORT`（非空、可解析为正整数时优先）；
2. `$DSH_HOME/.free-models-gateway/config.json` 的 `listen.port`；
3. `GATEWAY_DEFAULT_PORT`（`8787`）。

读文件失败、JSON 坏、字段缺失一律 **try/catch 静默回退**，绝不抛错、不阻塞调用方。

**`CHANNEL_DEFS` 的 `regions` 字段**（0.3 已引入，0.4 依赖它做展开）：

- `workbuddy`: `['cn', 'global']`
- `qoder`: `['qoder-cn', 'qoder']`
- `cursor` / `kilo` / `opencode`: `['default']`

## 3. `probeChannel` 返回结构（U1）

沿用 0.3 顶层字段（`key` / `label` / `signedIn` / `detail` / `statusText` / `loginHint` / `loginKind` / `canCheckin` / `files` / `gateway`），**新增**：

```js
regions: [
  { id, label, signedIn, detail, statusText },  // 逐区状态；单区通道长度为 1
]
```

聚合规则：

- 顶层 `signedIn` = **任一区 `signedIn === 'yes'` → `'yes'`**（否则按原有降级顺序）；
- 顶层 `statusText` / `detail` 保留原语义（0.3 已有断言不变）；
- `probeWorkbuddyUsage` 并发查 `cn` / `global` 两条 `GET /plugins/dsh-connect-workbuddy/usage?region=…`；
- 单区通道用 `singleRegionOf` 给 `regions`（长度 1）；未知通道给 `default`；
- 所有出口（成功 / 401 / 超时 / 抛错）都保证 `regions` 是数组，不出现 `undefined`。

**`channelCache.list` 的元素就是 `probeChannel` 返回值**，因此 `regions` 自动进缓存。

## 4. `lib/index.js`（U2）

### 4.1 `channelRows(locale)` —— 多区通道按区展开

- `def.regions.length >= 2` 的通道（WorkBuddy / Qoder）在**通道页签与登录页签**各展开成每区一行；
- 行标签形如 `WorkBuddy·国内`、`WorkBuddy·国际`（`toRowLabel(label, regionName)`，区域名走 `regionLabelOf`）；
- 每区状态取 `p.regions[i].statusText`，为空时回退顶层 `statusText`；
- 没有 `regions`（旧缓存 / 探测失败）时仍按 `def.regions` 展开，状态回退顶层；
- 单区通道（cursor / kilo / opencode）仍是一行，行为与 0.3 完全一致；
- 返回类型不变：`[label, statusText][]`。

### 4.2 登录页签 `options id=loginRegion`

- 只在 `currentTab === 'login'` 时出现在视图里，字段：

```js
{ type: 'options', id: 'loginRegion', options: [{label:'国内',value:'cn'},{label:'国际',value:'global'}], selected: { $: 'data.loginRegion' } }
```

- data 侧字段 `loginRegion`（当前选择，默认 `'cn'`）；
- action `loginRegion(scope, event)`：接受 `event.value`（字符串或 `{ value }`），**只接受 `'cn' | 'global'`**，其它值原样忽略并返回 `{ refresh: false }`；成功时 `{ refresh: true }`。

### 4.3 `login:start` 的 region 取值规则

优先级（从高到低）：

1. `event.value.region` / `event.value.loginRegion`（显式传入）；
2. 登录页签选中的 `loginRegion`（且必须在 `def.regions` 内）；
3. `def.regions[0]`。

随后 `POST /api/channels/<key>/login` 的 body 为 `{ region }`；`login:poll` 用同一 `region`（`pollChannelLogin(key, loginId, { region })`）。`loginStates` / `lastLogin` 都记 `region`，事件未带参数时沿用上一次的 `region`，并再用 `pickLoginTarget(event, lastLogin)` 兜底。

### 4.4 动作收敛（≤ 4 个按钮）

视图 `actions` 组件固定 4 个按钮：

| 按钮 | action id |
|---|---|
| 刷新 | `refresh` |
| 登录 | `login:start` |
| 我已完成授权 | `login:poll` |
| 测速（primary） | `bench` |

下列处理函数**仍保留在 `actions` 映射里**（可用事件触发，只是不再占按钮位）：

`group` / `tab` / `loginRegion` / `refresh` / `bench` / `tps-reset` / `probe` / `login:start` / `login:poll` / `logout` / `key:set` / `checkin:run`

删除任何 handler 属于破坏性变更，0.4 不做。`logout` 与 `checkin:run` 仍可按通道 / 区域调用（`event.region` 或 `def.regions[0]`）。

### 4.5 关于页版本（待 U2 补齐）

关于页的 `version` 行改显示 `0.4.0`，与 `package.json` 的 `version` 一致。

**现状（截至契约定稿）**：`lib/index.js` 关于页仍为 `'0.3.0'`，尚未对齐。这是 U2 范围内的一行改动；U2 未改之前，本契约只把它记为**已知待办**，不视为已满足。验收时以 `grep -n "'0.3.0'" lib/index.js` 无命中（除 `engines.dsh` 宿主范围字符串所在文件外）为准。

## 5. `lib/settings-data.js`（U3）

- `channelRow(p, locale)` 的 `subtitle` 仍是**单行 ≤ 40 字**（`SUBTITLE_MAX = 40`）；
- WorkBuddy 且 `p.regions.length >= 2` 时，`subtitle` 在原有 `statusText` 后追加区域摘要，形如
  `国内:已登录 · 国际:未登录`（`en` locale 为 `CN:signed in · Global:signed out`）；
- `regions` 不存在 / 长度 < 2 时**保持 0.3 行为**（不追加），向后兼容；
- `checked` 语义：`signedIn === 'yes'` **或** 任一 `regions[i].signedIn === 'yes'`；
- 区域名优先用 `channels.js` 导出的 `regionLabelOf`，取不到时用本文件自带小表兜底；
- `CHANNELS_CACHE_MS = 15_000`、`CHANNELS_PROBE_BUDGET_MS = 2500` 不变；`channelsSettingsData` 把 `locale` 透传给 `channelRow`。

## 6. 兼容性总则

- 0.3 的全部导出、字段、视图结构**只增不改**；0.3 的测试断言一条不改即可通过；
- `engines.dsh` 保持 `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0`（那是**宿主版本范围**，不是插件版本）；
- `package.json` `version` = `0.4.0`（唯一的 manifest 改动；其余字段一律不动，含 `contributes.settings.items` 3 项、`files`、`repository`、无依赖区）；
- `cordis.patch.yml` 不变；
- 打包产物名 `local-free-models-dsh-go-0.4.0.tgz`。

## 7. 文案红线

- 禁止把用户引向外部页面：文档与代码注释里不得出现把用户导向外部界面的说法（三条禁词见计划文件）；本仓库的 `README.md` 与 `CONTRACT-0.4.md` 必须 **0 条**；
- 统一用「面板」「原生面板」「设置 › 插件」来指界面位置；
- 面板 / toast / 设置 subtitle 的文案长度上限：toast ≤ 40 字、settings subtitle ≤ 40 字；
- 未知状态如实写（`未知` / `unknown`），不假成功。

## 8. 验收命令（lead 执行）

```sh
node --check lib/*.js
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load      # 期望 0 错误
for f in test/*.test.mjs; do node --test --test-concurrency=1 "$f"; done
grep -rniE "<禁词三条>" README.md CONTRACT-0.4.md   # 期望 0 条
npm pack --pack-destination /sdcard/Download/DSH-Go/                 # 产出 local-free-models-dsh-go-0.4.0.tgz
```

单文件测试必须带 `--test-concurrency=1`（测试对全局 `fetch` 打桩，并发会互相干扰）。
