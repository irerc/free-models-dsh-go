# local-free-models-dsh-go

DSH Go 原生插件：「免费模型总览」状态条 + 原生面板。给 DSH Go 手机 App 用，与 `dsh-free-models-suite` 共存（不冲突、不注册宿主路由）。

## 功能

- **状态条**（`composer.strip`，id `free-models`）：显示已测模型数 / 测速中状态，点按打开面板。
- **原生面板**（`panels`，id `overview`，placement `session.tab` + `features`）：
  - 总览：台账状态、已测模型数、最快/最慢 TPS、在线状态、候选通道数、本地额度；
  - 模型：模型目录（`catalog-cache/v2.json` 前 20 个）；
  - 厂商：按厂商分组的模型数 Top 20；
  - 额度：未过期的本地额度记录；
  - 测速：TPS 台账记录；
  - 动作：刷新、开始测速、重置测速台账。
- 数据全部**只读本地文件**：
  - `$DSH_HOME/.dsh-free-models-tps.json`（TPS 台账）
  - `$DSH_HOME/.dsh-free-models-quota.json`（额度台账）
  - `$DSH_HOME/data/dsh-opencode-bridge/catalog-cache/v2.json`（模型目录缓存）
  - 台账缺失视为正常空态（「暂无测速数据」/「无额度记录」），不造数据；坏 JSON 才报「台账不可读」。

## 安装

在 DSH Go App 里：设置 › 插件 › 已安装 › **从本地导入**，选择本包的 `.tgz`（或从 DSH Go 插件市场安装）。装好后重启引擎。

手工安装（本机）：

```sh
dsh plugin --profile web add /path/to/local-free-models-dsh-go-0.1.1.tgz
```

开发时也可以把插件目录放进 `$DSH_HOME/dsh-go/plugins/local-free-models-dsh-go/` 再 `dsh plugin --profile web add <目录>`。

## 兼容性

- `engines.dsh`: `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0`
- 在 DSH 0.3.0-rc.2（DSH Go 2.3.3 内置）上验证：`check.mjs --load` 4 视图通过，面板数据三场景（空台账 / 有台账 / 坏 JSON）与五页签切换通过。

## 已知限制

- DSH Go 宿主对无 owner 认证的 `/plugins/*` HTTP 请求返回 401；面板数据走本地文件，不受影响；但面板里的「开始测速」「重置测速台账」走 `POST /plugins/dsh-free-models-suite/*`，在 DSH Go 里可能失败（需要套件路由改为匿名或插件直调套件内部函数）。
- 改插件 `lib/` 后需重启 DSH Go 引擎生效。

## 许可

MIT
