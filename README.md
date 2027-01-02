# local-free-models-dsh-go

DSH Go 原生插件：「免费模型」状态条 + 原生面板，把免费模型网关的各通道登录、签到、额度、配置、测速都放进 App 里的面板直接操作。与 `dsh-free-models-suite` 共存（不冲突、不注册宿主路由）。

## 功能

- **状态条**（`composer.strip`，id `free-models`）：显示已测模型数与测速状态，点按打开面板。
- **原生面板**（`panels`，id `overview`，placement `session.tab` + `features`）——单个面板内 12 个页签：
  - 总览：网关状态、通道概览、已测模型数、最快 / 最慢 TPS、本地额度；
  - 通道：5 个通道（workbuddy / qoder / cursor / kilo / opencode）的登录状态与操作；WorkBuddy 按国内 / 国际分区各占一行；
  - 路由：兜底路由（All Auto 轮换顺序）；
  - 候选：候选通道列表；
  - 模型：模型目录（`catalog-cache/v2.json` 前 20 个）；
  - 厂商：按厂商分组的模型数 Top 20；
  - 额度：本地额度记录；
  - 测速：TPS 台账，含「开始测速 / 重置台账」；
  - 登录：点「登录」生成授权链接，浏览器授权后回来确认；
  - 签到：各通道每日签到；
  - 配置：网关地址、API Key 填写；
  - 关于：版本 0.4.0。
- **设置入口**（3 个 `settings.items`，都指向同一个 `overview` 面板）：All Auto 轮换、兜底路由、通道登录。
- 数据来源：
  - 本机网关 `http://127.0.0.1:8787`（**默认**；端口按 `FMG_PORT` 环境变量 › `$DSH_HOME/.free-models-gateway/config.json` 的 `listen.port` › `8787` 的顺序兜底）；
  - `$DSH_HOME` 下的本地文件（TPS 台账 `.dsh-free-models-tps.json`、额度台账 `.dsh-free-models-quota.json`、模型目录 `data/dsh-opencode-bridge/catalog-cache/v2.json`）；
  - 宿主匿名路由 `GET /plugins/dsh-connect-workbuddy/usage?region=cn|global`（workbuddy 登录状态的辅助判定）。
  - 台账缺失视为正常空态，不造数据；坏 JSON 才报「台账不可读」。

## 0.4.0 变更

- **WorkBuddy 双区域独立显示与登录**：`WorkBuddy·国内`（`cn`）与 `WorkBuddy·国际`（`global`）在通道 / 登录页签各占一行、各自显示登录状态，不再合并成一行只给一个结论；`probeChannel` 返回 `regions` 数组（逐区 `{ id, label, signedIn, detail, statusText }`），旧的顶层字段保留且取「任一区已登录优先」。
- **区域选择**：登录页签多一个「登录区域」选项（国内 / 国际），点「登录」时把所选 `region` 提交给网关的登录接口；「我已完成授权」沿用同一区域。
- **动作按钮收敛到 4 个**：`刷新`、`登录`、`我已完成授权`、`测速`（测速为主动作）。退出登录、写 API Key、签到、重新探测、清空台账仍在 `actions` 映射里保留原有处理函数，不再占用按钮位；面板提示会说明如何回到对应页签操作。
- **网关端口兜底**：`gatewayBase()` 按 `FMG_PORT` 环境变量 › `$DSH_HOME/.free-models-gateway/config.json` 的 `listen.port` › `8787` 取端口，读不到或解析失败一律静默回退，不抛错。仍可用 `FMG_PORT=18899` 显式覆盖。
- **设置条目摘要**：设置 › 通道登录这一行的副标题对 WorkBuddy 追加区域摘要（如「国内:已登录 · 国际:未登录」），「任一区已登录」即勾选。
- **region 校验**：`channels.js` 新增导出 `REGION_LABELS`、`regionLabelOf`、`isValidRegion` 与 `gatewayBase`；未知区域原样回显，不抛错。
- 详细变更与兼容性说明见 `CONTRACT-0.4.md`。

## 安装

在 DSH Go App 里：设置 › 插件 › 已安装 › **从本地导入**，选择本包的 `.tgz`。装好后重启 App。

手工安装（本机）：

```sh
dsh plugin --profile web add /path/to/local-free-models-dsh-go-0.4.0.tgz
```

开发时也可以把插件目录放进 `$DSH_HOME/dsh-go/plugins/local-free-models-dsh-go/` 再 `dsh plugin --profile web add <目录>`。

**改 `lib/` 后必须重启 DSH Go App 才生效**（引擎只在启动时加载插件）。

## 网关

- 默认地址 `http://127.0.0.1:8787`；换端口优先设 `FMG_PORT`（插件读它的值）。
- 没设 `FMG_PORT` 时，插件会读 `$DSH_HOME/.free-models-gateway/config.json` 里的 `listen.port` 作为兜底；两者都没有才用 `8787`。配置文件损坏或字段缺失时静默回退，不报错。
- 数据目录 `~/.free-models-gateway`（`FMG_DATA_DIR` 可覆盖）：`config.json`、`master.key`、`channels/`、`logs/gateway.log`。
- 仓库自带启动脚本 `tools/gateway-up.sh`：
  ```sh
  sh tools/gateway-up.sh            # 默认 8787
  FMG_PORT=18899 sh tools/gateway-up.sh
  ```
  必须用 `sh` 调（sdcard 挂载是 fuseblk，脚本的可执行位不可用）。脚本用 `GET /api/status` 探测，**返回 401 也算网关在运行**（说明端口上是网关，只是需要管理令牌）。
- 单独跑网关（无管理令牌，本机环回可直接用）：
  ```sh
  node gateway.mjs serve           # 默认 8787；FMG_PORT / FMG_DATA_DIR 可覆盖
  ```

## 登录流程（面板内）

1. 面板 › 登录页签（或通道页签）点「登录」→ 生成授权链接（`login:start` 返回链接并复制）。
2. 把链接粘贴到浏览器完成授权（qoder / cursor 是设备码链接，workbuddy 是 codebuddy 授权页）。
3. 回到面板点「我已完成授权」→ 插件轮询（每 3 秒，单次最多等 58 秒），成功即刷新面板。

登录页签另有「登录区域」选择（国内 / 国际）：workbuddy 点「登录」时按所选区域发起，两个区域的状态在通道 / 登录页签各占一行。其它通道只有一个区域，选项对它不产生作用。

各通道登录方式：

| 通道 | 登录方式 |
| --- | --- |
| workbuddy | 浏览器授权（cn / global 两区） |
| qoder | 浏览器设备码授权 |
| cursor | 浏览器设备码授权 |
| kilo | 免登录，填 API Key |
| opencode | 免登录（无登录动作） |

## 已知限制（请先看这里）

1. **App 自己启动的 8787 网关带随机管理令牌**（32 位 hex，存在 App 私有的 SharedPreferences `fmg_prefs` 里，插件在 proot 里读不到）。因此插件对 8787 的 `/api/*` 请求会返回 **401**：通道状态读不到、登录 / 登出 / 写 API Key / 签到都会失败，面板会如实显示「本地网关需要管理令牌，暂时无法读取通道状态」。这是 App 侧的架构限制，不是面板 bug。
   - 只有在**无管理令牌的本机网关**下（`node gateway.mjs serve` 或 `FMG_PORT=… sh tools/gateway-up.sh` 起的实例）这些动作才完整可用。
2. DSH Go 宿主对无 owner 认证的 `/plugins/*` 请求返回 401。面板数据主要走本地文件与网关，不受影响；但「开始测速 / 重置台账」依赖本地文件写入，在 App 里如遇 401 说明走的是宿主路由。
3. 签到：网关对 workbuddy 的签到接口在 DSH Go 里未开放（401），其余通道无签到功能；面板会如实显示失败原因，不假成功。0.4.0 起签到、退出登录、重新探测、清空测速台账这些动作不再占动作栏按钮位（动作栏固定 4 个：刷新 / 登录 / 我已完成授权 / 测速），对应功能仍在面板里保留入口，见各页签提示。
4. 本插件不提供任何外部页面入口，所有操作都在 DSH Go 面板内；涉及浏览器的一步只有 OAuth 授权（由网关返回的链接打开）。

## 开发与测试

```sh
node --check lib/*.js
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load      # 期望 0 错误
for f in test/*.test.mjs; do node --test --test-concurrency=1 "$f"; done
```

**测试必须加 `--test-concurrency=1`**：三个测试文件都用了 `node:test` 且对全局 `fetch` 打了桩，并发跑会互相干扰导致挂死。

测试文件：

- `test/channels.test.mjs`：通道探测 / 登录 / 登出 / API Key / 签到 / 网关 401 分支，0.4 起含 WorkBuddy 两区状态与端口兜底用例；
- `test/plugin.test.mjs`：宿主面板注册、`login:start` / `login:poll` 契约、设置项数据、资源释放，0.4 起含「WorkBuddy·国内 / 国际」两行与动作数 ≤ 4 用例；
- `test/bench.test.mjs`：TPS 测速逻辑。

打包（发布用）：

```sh
npm pack --pack-destination /sdcard/Download/DSH-Go/    # 产出 local-free-models-dsh-go-0.4.0.tgz
```

## 兼容性

- `engines.dsh`: `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0`
- 在 DSH 0.3.0-rc.2（DSH Go 内置）上验证：`check.mjs --load` 0 错误（状态条 1 · 面板 1 · 设置项 3，宿主半侧 5 项可用）。

## 许可

MIT
