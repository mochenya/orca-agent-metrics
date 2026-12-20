# 采集机制与更新时机

## 边界

```text
orca-plugin.json       声明 trusted-worker、面板、命令和八个状态栏项
src/
  focus.ts             只读解析当前标签和原生会话标识
  adapters.ts          处理文件偏移、响应去重、客户端字段和时间
  metrics.ts           纯函数聚合、单位和底栏文案
  worker.ts            生命周期、调度、持久化偏好、Orca Host API
  panel.html           隔离的 HTML 面板，无框架和外部资源
tests/
  metrics.test.ts      合成事件、临时文件和内存数据库
```

公开的 `agent.status.changed` 面向终端状态，缺少 Native Chat 中逐条模型响应的用量。插件通过读取已保存的变化实现 L1（轮次完成）和 L2（响应完成）更新。无需接管 ACP、修改客户端或拦截模型请求。

## 定位当前聊天

1. 从 `$XDG_CONFIG_HOME/orca`（默认 `~/.config/orca`）读取 `orca-profile-index.json` 的 activeProfileId。
2. 打开 `profiles/<id>/profile-state.db`。在 `profile_state_document_parts` 的 workspaceSession 域中依次读取 activeWorktreeId、activeGroupIdByWorktree 和 tabGroups，获取活动组的 activeTabId。后台任务可能最后写入数据，因此不按文件修改时间选会话。
3. 在 `agent-session-domain.db` 用 agent_session_tabs 关联 agent_session_records，取 providerHandleChain 最后一项的 threadId 或 nativeId。按开始时间读取 journal_items 中可见的 turn，并倒序提取最新有效的 `contextUsage`（区分 `report` 与 `estimate`）供面板展示上下文窗口占用。
4. 切换原生标识后丢弃前一个采集器的内存状态。首次读取该记录历史，此后使用增量游标。没有可用聊天时清空展示，保留面板入口。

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

`get` 返回 `{data, issue, lang, hidden}`，data 为 Snapshot 或 null。打开面板先订阅 `changed` 再请求当前值。Worker 只推送发生变化的视图，历史最多 24 条，聚合使用全部已采集记录。状态栏按项比较后调用 statusBar.update。`language` 和 `visibility` 写入 storage:own。点击绑定的 show 命令时，用 execFile 运行 plugin list 和 plugin open，避免拼接 shell 字符串。若插件同名冲突或找不到 CLI，可手动从右侧栏打开。

## 排障

- `Metrics —` 持续存在时先确认聊天已经开始，检查 profile、原生句柄及 [客户端路径](metrics.md)。不根据相似标题猜测会话。
- `orca-ide plugin logs local.agent-metrics --json` 查看宿主错误。诊断时不要公开 dev request 结果中的真实活动时间或本地路径。
- 更新 Orca 后重新生成 SDK，使用临时数据库验证焦点查询，再用 plugin shot 检查状态栏和面板。不要针对真实会话运行写入测试。
