<h1 align="center">Orca Agent Metrics</h1>

<p align="center">
  在 Orca 状态栏查看每轮对话的 Token 用量、缓存命中率和响应速度。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Orca-1.4.315%2B-5657A5?style=flat-square" alt="Orca 1.4.315+" />
  <img src="https://img.shields.io/badge/Linux-181F33?style=flat-square&amp;logo=linux&amp;logoColor=white" alt="Linux" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-20283C?style=flat-square&amp;logo=pnpm" alt="pnpm" />
</p>

<p align="center">
  <a href="#quickstart">快速开始</a> ·
  <a href="#support">客户端支持</a> ·
  <a href="docs/metrics.md">指标字典</a> ·
  <a href="#contributing">参与开发</a>
</p>

![Orca Agent Metrics 功能预览，左侧为用量摘要，右侧为使用示例数据渲染的 OpenCode 详情面板](docs/assets/overview.png)

## ✨ 从状态栏到单次响应

- **看增量**　`↓128k(+3.22k)` 表示会话累计使用了 128k 未缓存输入 Token，其中 3.22k 来自本轮。切换聊天时，统计随当前标签页更新。
- **看窗口与花费**　独立显示当前会话的上下文窗口占用与上限（区分报告值与估算值）；下方可展开「预估花费」，基于缓存的 `models.dev` 公开单价估算（支持长上下文阶梯价、手动刷新，区分免费 `$0.00` 与未命中 `—`）。
- **查缓存**　点击 `Hit 95.8% ×7`，查看本轮 7 条响应的缓存读取、写入和未缓存输入占比；缺失写入项时按双项口径计算并标注。
- **找慢响应**　对照首 Token 延迟（TTFT）和输出速度（TPS），展开最近 24 条响应中的任一条查看明细；缓存未命中步自动标注。
- **自定义底栏**　在面板中切换图标、中文或英文，隐藏不常用的指标组。

<a id="quickstart"></a>

## 🚀 快速开始

适用于 **Linux · Orca Native Chat**，已在 Orca 1.4.315 验证。启用插件功能后，在终端运行以下命令即可从 GitHub 安装，无需克隆仓库或安装开发依赖。

```sh
orca-ide plugin install mochenya/orca-agent-metrics
```

首次安装时，Orca 会返回 `approval_required`。确认来源为 `mochenya/orca-agent-metrics` 并检查权限后，执行返回结果中带 `--approve` 指纹的完整命令。打开一段已有对话，点击底栏任意指标即可展开 **Agent Metrics**。

> [!IMPORTANT]
> 插件以 `trusted-worker` 运行，拥有当前用户的文件访问权限。插件只读访问会话数据库和日志，不上传聊天内容，不保存对话副本。预估花费仅匿名 GET `https://models.dev/api.json` 获取公开单价，并将裁剪后的价格表缓存到本地缓存目录。

<details>
<summary>指定版本、打开面板、更新与卸载</summary>

按需选择一条命令。安装源使用 GitHub 仓库名，安装后的管理命令使用插件标识 `mochenya.agent-metrics`。

```sh
# 安装指定版本
orca-ide plugin install mochenya/orca-agent-metrics@v0.2.0

# 打开右侧面板
orca-ide plugin open mochenya.agent-metrics --panel metrics

# 更新
orca-ide plugin update mochenya.agent-metrics

# 卸载
orca-ide plugin uninstall mochenya.agent-metrics
```

</details>

<a id="support"></a>

## 🧩 客户端支持

| 客户端          | 输入 / 输出 |     缓存读 / 写     | 推理 Token |    TTFT    | TPS |
| --------------- | :---------: | :-----------------: | :--------: | :--------: | :-: |
| **Codex**       |      ✓      |        ✓ / ✓        |     ✓      | 整轮结束后 |  —  |
| **OpenCode**    |      ✓      |        ✓ / ✓        |     ✓      |  单次响应  |  ✓  |
| **Antigravity** |      ✓      | ✓ / —（不含写入项） |     —      |     —      |  —  |

运行中约每 500 ms 检查一次新记录。客户端写入用量后更新计数，整轮结束后保留增量，直到下一轮开始。缺少数据时显示 `—`；仅缺失缓存写入量（如 Antigravity）且输入与读取完整时，表格保留写入为 `—`，Hit 按双项口径 `读取 ÷ (未缓存输入 + 读取)` 计算并标注「不含写入项」。

统计依赖 Orca 和各客户端的内部存储格式。版本升级、历史截断或跨设备会话可能影响结果。详见 [数据来源与计算公式](docs/metrics.md)。

<a id="contributing"></a>

## 🛠️ 参与开发

使用 **Node.js 24** 和 **pnpm 12**。首次开发时用 Orca CLI 生成当前版本的 SDK 类型。

```sh
git clone https://github.com/mochenya/orca-agent-metrics.git
cd orca-agent-metrics
pnpm install --frozen-lockfile
orca-ide plugin types . --json
pnpm check
orca-ide plugin check . --json
orca-ide plugin dev load . --json
```

开发插件标识为 `local.agent-metrics`。授权后，开发目录中的代码变更会自动加载。请避免同时加载正式版与开发版。结束调试时，在仓库根目录运行 `orca-ide plugin dev unload . --json`。

`pnpm check` 运行 Oxfmt、Oxlint、TypeScript 和单元测试。修改适配器时，请用合成数据覆盖缺失字段、重复上报和时间边界。反馈问题时请附上版本号与复现步骤，避免公开原始会话、数据库或审批指纹。

[采集架构](docs/architecture.md) · [指标字典](docs/metrics.md) · [设计规范](docs/design.md) · [反馈问题](https://github.com/mochenya/orca-agent-metrics/issues)
