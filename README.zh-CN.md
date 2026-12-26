<div align="center">

<h1>Orca Agent Metrics</h1>

<p>在 Orca 状态栏实时查看每轮对话的 Token 用量、缓存命中率、TTFT/TPS、<br/>上下文窗口占用、预估花费与工具 / MCP 调用。</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://github.com/mochenya/orca-agent-metrics/releases/latest"><img src="https://img.shields.io/badge/version-v0.4.1-0f8a78?style=flat-square" alt="Version v0.4.1" /></a>
  <img src="https://img.shields.io/badge/Orca-1.4.315%2B-5657A5?style=flat-square" alt="Orca 1.4.315+" />
  <img src="https://img.shields.io/badge/Linux-181F33?style=flat-square&amp;logo=linux&amp;logoColor=white" alt="Linux" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-12-20283C?style=flat-square&amp;logo=pnpm" alt="pnpm 12" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4256D0?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <a href="#quickstart">快速开始</a> ·
  <a href="#highlights">核心特性</a> ·
  <a href="#support">客户端支持</a> ·
  <a href="#development">参与开发</a> ·
  <a href="docs/metrics.md">指标字典</a>
</p>

</div>

![Orca Agent Metrics 预览图，展示使用合成数据渲染的英文状态栏摘要与详情面板](docs/assets/overview.png)

<a id="highlights"></a>

## 核心特性

| 能力             | 说明                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **本轮增量**     | 底栏显示 `↓128k(+3.22k)` —— 会话累计未缓存输入 + 本轮增量。切换标签页时统计随当前聊天自动更新。                                                  |
| **上下文窗口**   | 与累计 Token 物理分开，展示单次占用 / 上限并区分 **报告值 / 估算值**；≥ 75% 显示琥珀色、≥ 90% 显示警示红。                                       |
| **预估花费**     | 默认折叠的分项明细，基于本地 ETag 缓存的 `models.dev` 公开单价估算，支持长上下文阶梯价（`基础 → 阶梯`）、手动刷新，区分免费 `$0.00` 与未知 `—`。 |
| **工具与 MCP**   | 按 `callId` 去重展示内置 / MCP 比例条与图例，次数严格右对齐，失败项以淡红徽章与失败率提示；支持展开 OpenCode `execute` 子调用。                  |
| **缓存与延迟**   | 写入完整时画青/蓝/金三色比例条，缺失写入项时按双项口径画双色条并标注；对照 TTFT / TPS 趋势线，展开最近 24 条响应明细，缓存未命中自动标出。       |
| **可定制与主题** | 面板支持切换 `↓ Icons`、`中文`、`English`，按需隐藏底栏指标组，或将工具/MCP 计数并入 `Hit`；自适应明暗主题。                                     |

![深色主题详情视图：左侧展示阶梯价与上下文琥珀色预警，右侧展示工具失败徽章与价格同步失败告警](docs/assets/dark-details.png)

<a id="quickstart"></a>

## 快速开始

适用于 **Linux · Orca Native Chat**，已在 Orca 1.4.315 验证。启用插件功能后，在终端直接从 GitHub 安装：

```sh
orca-ide plugin install mochenya/orca-agent-metrics
```

首次安装时，Orca 会返回 `approval_required`。确认来源为 `mochenya/orca-agent-metrics` 并核对权限后，执行返回结果中带 `--approve` 指纹的完整命令。打开一段已有对话，点击底栏任意指标即可展开 **Agent Metrics**。

> [!IMPORTANT]
> 插件以 `trusted-worker` 运行，拥有当前用户的文件访问权限。它只读访问本地会话数据库和日志，不上传聊天内容，不保存对话副本。仅有的外网请求为匿名的 `GET https://models.dev/api.json`（携带 ETag 同步公开单价并本地缓存），以及正式版每 24 小时一次的匿名 `HEAD https://github.com/mochenya/orca-agent-metrics/releases/latest` 重定向探测（仅在有新版本时显示按需更新提示条）。

<details>
<summary>指定版本、打开面板、更新与卸载</summary>

安装源使用 GitHub 仓库名，安装后的管理命令使用插件标识 `mochenya.agent-metrics`。

```sh
# 安装指定版本
orca-ide plugin install mochenya/orca-agent-metrics@v0.4.1

# 打开右侧面板
orca-ide plugin open mochenya.agent-metrics --panel metrics

# 更新
orca-ide plugin update mochenya.agent-metrics

# 卸载
orca-ide plugin uninstall mochenya.agent-metrics
```

</details>

<a id="support"></a>

## 客户端支持

| 客户端          | 输入 / 输出 |     缓存读 / 写     | 推理 Token |    TTFT    | TPS |   上下文窗口    |      MCP 识别      |
| --------------- | :---------: | :-----------------: | :--------: | :--------: | :-: | :-------------: | :----------------: |
| **Codex**       |      ✓      |        ✓ / ✓        |     ✓      | 整轮结束后 |  —  |     报告值      |     结构化字段     |
| **Pi**          |      ✓      |        ✓ / ✓        |   按上报   |     —      |  —  | 报告值 / 估算值 | `mcp__` 和嵌套调用 |
| **OpenCode**    |      ✓      |        ✓ / ✓        |     ✓      |  单次响应  |  ✓  |     估算值      |   `execute` 展开   |
| **Antigravity** |      ✓      | ✓ / —（不含写入项） |     —      |     —      |  —  |     估算值      |    `mcp_` 前缀     |

- 运行中约每 **500 ms** 检查一次新记录（空闲约 1.5 s），使用增量字节/时间戳游标读取。
- Pi 读取本地 Native Chat 会话文件，按上报显示单次响应耗时，推理已计入输出。会话和本轮用量包含缓存预热等额外消耗，响应历史只展示助手回复。
- 缺失字段始终显示 `—`，不伪造为 `0`。仅缺失缓存写入项（如 Antigravity）时，Hit 按 `读取 ÷ (未缓存输入 + 读取)` 计算并标注「不含写入项」。
- 预估花费不含分时定价（如 DeepSeek 高峰翻倍）、Batch 折扣与订阅套餐差异。
- 统计依赖 Orca 与各客户端的内部存储格式；版本升级、历史截断或远程会话可能影响覆盖范围。详见 [docs/metrics.md](docs/metrics.md)。

<a id="development"></a>

## 参与开发

使用 **Node.js 24** 和 **pnpm 12**。首次拉取仓库后，先生成当前 Orca 版本的 SDK 类型：

```sh
git clone https://github.com/mochenya/orca-agent-metrics.git
cd orca-agent-metrics
pnpm install --frozen-lockfile
orca-ide plugin types . --json
pnpm check
orca-ide plugin check . --json
orca-ide plugin dev load . --json
```

开发插件标识为 `local.agent-metrics`，请避免同时加载正式版与开发版。结束调试时运行 `orca-ide plugin dev unload . --json`。

使用合成数据与当前 `src/panel.html` 重新生成 README 预览图（需安装 Chrome/Chromium，也可通过 `CHROME_BIN` 指定）：

```sh
node scripts/render-screenshots.mjs
```

`pnpm check` 运行 Oxfmt、Oxlint、TypeScript 与单元测试。反馈问题时请附上版本号和复现步骤，避免公开原始会话、数据库或审批指纹。

---

<p align="center">
  <a href="docs/architecture.md">采集架构</a> ·
  <a href="docs/metrics.md">指标字典</a> ·
  <a href="docs/design.md">设计规范</a> ·
  <a href="https://github.com/mochenya/orca-agent-metrics/issues">反馈问题</a> ·
  <a href="LICENSE">MIT 许可</a>
</p>
