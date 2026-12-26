# 采集机制与更新时机

## 边界

```text
orca-plugin.json       声明 trusted-worker、面板、命令和八个状态栏项
src/
  focus.ts             只读解析当前标签和原生会话标识
  adapters.ts          处理文件偏移、响应去重、客户端字段、模型标识和时间
  pricing.ts           models.dev 精简定价索引、跨平台磁盘缓存、ETag 同步、模型匹配与单条费用估算
  updates.ts           GitHub 最新 Release 重定向检查、SemVer 比较、缓存与 CLI 更新结果解析
  metrics.ts           纯函数聚合（含严格费用求和）、单位和底栏文案
  worker.ts            生命周期、调度、后台价格同步与更新检查、持久化偏好、Orca Host API
  panel.html           隔离的 HTML 面板，无框架和外部资源
tests/
  metrics.test.ts      合成事件、临时文件和内存数据库
  pi.test.ts           Pi 本地句柄、增量用量、计价、嵌套工具与隐私边界
  pricing.test.ts      合成价格表、跨平台缓存路径、ETag 同步、阶梯价与边界测试
  updates.test.ts      SemVer、URL/重定向校验、开发版过滤与 CLI 退出码测试
```

公开的 `agent.status.changed` 面向终端状态，缺少 Native Chat 中逐条模型响应的用量。插件通过读取已保存的变化实现 L1（轮次完成）和 L2（响应完成）更新。无需接管 ACP、修改客户端或拦截模型请求。

## 定位当前聊天

1. 从 `$XDG_CONFIG_HOME/orca`（默认 `~/.config/orca`）读取 `orca-profile-index.json` 的 activeProfileId。
2. 打开 `profiles/<id>/profile-state.db`。在 `profile_state_document_parts` 的 workspaceSession 域中依次读取 activeWorktreeId、activeGroupIdByWorktree 和 tabGroups，获取活动组的 activeTabId。后台任务可能最后写入数据，因此不按文件修改时间选会话。
3. 在 `agent-session-domain.db` 用 agent_session_tabs 关联 agent_session_records，取 providerHandleChain 最后一项的 threadId 或 nativeId。按开始时间读取 journal_items 中可见的 turn，倒序提取最新有效的 `contextUsage`（区分 `report` 与 `estimate`），并读取可见轮次关联的 `kind='tool-call'` 轻量元数据（`callId`、`name`、`state`、`mcpIdentity`，不读取 `input`/`output`）按 `callId` 去重。OpenCode 存在 `execute` 调用时，在 `src/adapters.ts` 中增量读取 `opencode.db` 的 `session_part`（`state.metadata.toolCalls`）展开子调用；无该表或为空时退回记为单次 `execute`。
4. 切换原生标识后丢弃前一个采集器的内存状态。首次读取该记录历史，此后使用增量游标。没有可用聊天时清空展示，保留面板入口。

Pi 的 `handle.nativeId` 是 JSONL 绝对路径。仅 Pi 允许路径型标识，其他客户端仍校验短 ID。适配器校验文件路径与解析符号链接后的实际路径，限定在账户的 `sessions` 目录或 Worker 环境指定的 `PI_CODING_AGENT_SESSION_DIR` 绝对目录内。无需扫描工作区或按修改时间猜测文件。运行中已有句柄但文件尚未创建时，先显示 Orca 轮次、上下文和工具统计，后续轮询再补用量。Pi 的工具子调用按 `toolCallId` 关联 Orca 可见调用，内存只保留计数所需的工具名、状态和关联标识。

这是持久化焦点快照。切换后需要等 Orca 保存并且下一次采样完成。多窗口、远程主机、旧版 profile 和供应商切换前的用量没有完整覆盖。时间统计基于 Orca 可见轮次，用量基于最新关联的客户端记录，两者历史范围可能不同。

## 轮询和结算

| 时机         | 行为                                                               |
| ------------ | ------------------------------------------------------------------ |
| Worker 启动  | 读取语言和隐藏项，加载当前会话                                     |
| 运行中       | 每次处理结束约 500 ms 后读取焦点、轮次和增量，按时间戳重新计算耗时 |
| 新响应写入   | 下一次采样更新用量和响应数，有完整时间字段才计算速度               |
| 完成或中断   | 有 completedAt 时冻结耗时，保留本轮增量并继续接收迟到的 Usage      |
| 空闲或无数据 | 每次处理结束约 1.5 s 后重新检查，适应切换标签和源文件晚创建        |
| 新轮次       | 用新的 startedAt 划定本轮，之前的记录仍在会话统计中                |
| 关闭         | deactivate 取消调度，数据库和文件句柄在每次读取后关闭              |

使用串行 setTimeout 防止慢查询叠加。计时基于实际时间戳，避免把采样次数当成时长。JSONL 按字节读取到最后一个换行，未完成的行留到下次。inode 改变或文件缩短时重建记录。SQLite 用 time_updated 包含边界的查询，并以消息 ID 覆盖，避免同毫秒漏项。删除历史或原地重写可能需要重启 Worker 重建缓存。

## Worker 与面板

`get` 返回 `{data, issue, lang, hidden, toolsInHit, update}`，data 为 Snapshot 或 null；`refreshPrices` 触发后台价格表条件刷新并立即返回当前视图；`checkUpdate` / `applyUpdate` / `dismissUpdate` 处理正式版的版本检查、直接调用 `orca-ide plugin update`（永不自动传 `--approve`）及忽略指定版本。打开面板先订阅 `changed` 再请求当前值。Worker 只推送发生变化的视图，历史最多 24 条，聚合使用全部已采集记录。面板只接收数值汇总、费用口径状态、命中的 `models.dev` 公开条目键（`provider/modelId`）、版本更新状态以及工具/MCP 调用计数与本地 server/工具名排行（不包含工具入参/输出、本地自定义渠道名、原始模型别名或完整价格表）。状态栏按项比较后调用 statusBar.update（受 Orca 单插件最多 8 个状态栏项限制，工具与 MCP 计数通过默认关闭的 `toolsInHit` 开关按需附加在 `hit` 项后）。`language`、`visibility`、`toolsInHit` 和 `dismissedUpdateVersion` 写入 storage:own。点击绑定的 show 命令时，用 execFile 运行 plugin list 和 plugin open，避免拼接 shell 字符串。若插件同名冲突或找不到 CLI，可手动从右侧栏打开。

## 价格表缓存与同步

- **上游与隐私**：Worker 匿名 `GET https://models.dev/api.json` 获取公开标价（携带 `If-None-Match` ETag 条件请求），不发送任何会话内容、本地路径或模型 ID；`panel.html` 不直接联网。
- **裁剪与缓存路径**：仅保留各模型的 `cost` 数值字段（约 7.2 MB → 0.9 MB），原子写入（同目录临时文件 + `rename`）平台标准缓存目录：`linux` 为 `$XDG_CACHE_HOME/orca-agent-metrics/models-dev-prices.json`（默认 `~/.cache/...`），`darwin` 为 `~/Library/Caches/...`，`win32` 为 `%LOCALAPPDATA%/orca-agent-metrics/models-dev-prices.json`（默认 `~/AppData/Local/...`）。
- **刷新策略**：启动先读本地缓存并立即开始轮询，不因离线阻塞启动。缓存超过 24 小时后台静默刷新；304 仅更新 `fetchedAt`；失败保留旧缓存并 30 分钟后重试；用户可在展开的「预估花费」卡片点击「刷新」手动触发。刷新完成后重新对内存中的全部已采集历史行计价并推送视图。

## 更新检查与触发

- **上游与缓存**：正式安装版（`isDev === false`）启动时读取本地 `latest-release.json`（与价格表同缓存目录），超过 24 小时匿名发送 `HEAD https://github.com/mochenya/orca-agent-metrics/releases/latest`（`redirect: "manual"`，仅解析 `Location` 响应头里的 `/releases/tag/vX.Y.Z`，避开 `api.github.com` 的匿名 IP 限流；失败静默并在 30 分钟后重试）。开发版（`local.agent-metrics`）跳过自动检查与提醒。
- **执行与安全边界**：仅在存在新版本（或更新审批/失败反馈）时于面板顶栏下方展示提示条，平时完全隐藏。点击「更新」后由 Worker 调用 `execFile(cli, ["plugin", "update", pluginKey, "--json"])`，**绝不自动传 `--approve`**；退出码 `3`（`approval_required` / `approval_stale`）或失败时转为展示可复制的终端命令（校验命令格式与插件标识），退出码 `0` 或更新期间 Worker 重启断连均提示正在重载。

## 排障

- `Metrics —` 持续存在时先确认聊天已经开始，检查 profile、原生句柄及 [客户端路径](metrics.md)。不根据相似标题猜测会话。
- `orca-ide plugin logs local.agent-metrics --json` 查看宿主错误。诊断时不要公开 dev request 结果中的真实活动时间或本地路径。
- 更新 Orca 后重新生成 SDK，使用临时数据库验证焦点查询，再用 plugin shot 检查状态栏和面板。不要针对真实会话运行写入测试。
