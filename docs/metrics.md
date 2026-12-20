# 指标字典

## 时间范围

- **Session / 会话** 指当前聊天关联的客户端记录。累计 Token 是已观测响应的和，包含重复发送的历史上下文。上下文窗口占用不能替代累计用量。
- **Turn / 轮次** 指用户发送消息后 Agent 执行的一轮工作。增量来自时间戳不早于最新可见轮次 startedAt 的响应，保留至下一轮。未收到记录时显示未知。
- **Response / 响应** 指适配器能独立识别的用量记录。× 表示已记录响应数，不代表精确的底层 HTTP 请求数。重试、合并和缺失上报都会影响计数。
- **工作时长** 是按开始时间排序的可见轮次时间区间并集。包含工具执行和轮内等待，排除轮次之间的空闲。运行中以当前时间为终点。已停止却无结束时间的区间不贡献时长。

## 计算

| 字段         | 定义                                                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| input        | 未缓存输入，排除可识别的缓存读取与写入                                                                                                                                                                                                                                                                              |
| output       | 客户端报告的输出量。Codex 可能包含推理                                                                                                                                                                                                                                                                              |
| reason       | 单独报告的推理量，不能无条件加到 output                                                                                                                                                                                                                                                                             |
| read / write | 被复用的输入和写入缓存的输入，单位均为 token                                                                                                                                                                                                                                                                        |
| Hit          | 已知写入量时为 `100 × Σread / (Σinput + Σread + Σwrite)`；仅缺失 `write`（如 Antigravity）且 `input`、`read` 完整时，按双项口径 `100 × Σread / (Σinput + Σread)` 计算并标注「不含写入项」，同时保留 `write` 字段为 `—`（不伪造为 0）。分母为零或 `input`/`read` 缺失则不可算                                        |
| 上下文窗口   | 取自 Orca `journal_items` 中最新有效的 `turn.body.contextUsage`。`kind = report`（Codex/Pi）读取 `usedTokens`、`windowTokens ?? window.tokens`、`percentage`；`kind = estimate`（Antigravity/OpenCode）读取 `used.usage.inputTokens`（及可选缓存读写字段）与 `window.tokens`。属于单次窗口占用，不与累计 Token 混算 |
| TTFT         | Codex 用整轮 time_to_first_token_ms，OpenCode 用本轮第一条已完成助手消息 firstToken − created。首 Token 可能是推理，并不保证等于首次可见正文                                                                                                                                                                        |
| TPS          | 最近一次响应 output × 1000 / (streamed − firstToken)，时间单位为毫秒。生成区间必须为正，包含可能的推理阶段。避免混入工具耗时                                                                                                                                                                                        |

某个字段只要有一条记录缺失，该范围的该项就显示 `—`，不会把缺失值当作 0。实际报告的零值正常显示。时间戳用本地客户端观测值，跨时钟、日志延迟或秒级精度可能造成边界归属偏差。

## 数据源

| 客户端      | 数据                                                                                       | 更新、限制                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | 账户目录下 `sessions/<codexRolloutSuffix>` 的 event_msg                                    | total_token_usage.total_tokens 超过上次高水位才纳入 last_token_usage。输入减 cached_input_tokens 和已知的 cache_write_input_tokens。task_started 清空首字，task_complete 补齐。若累计计数回退或漏写，可能少计。无单次 TPS                                                                                                                                                                       |
| OpenCode    | `$XDG_DATA_HOME/opencode/opencode.db`，默认 `~/.local/share/opencode/opencode.db`          | session_message 的 assistant 行，tokens.input、output、reasoning、cache.read/write。只统计带 time.completed 的消息，duration = completed − created。旧版 message 表尚未接入                                                                                                                                                                                                                     |
| Antigravity | Orca 目录中 `agy-sessions/*/brain/<nativeId>/.system_generated/logs/transcript_full.jsonl` | 按 step_index 覆盖 DONE 且带 output_tokens 的步骤。用 input_tokens、cache_read_tokens 和可选 cache_write_tokens。实测日志不包含独立的 `cache_write_tokens`，新增输入均在 `input_tokens` 内，因此表格保留写入为 `—`，Hit 按双项口径 `read / (input + read)` 计算并标注「不含写入项」。跨轮次可能出现真实的 `cache_read_tokens = 0`（缓存未命中/冷启动）。无推理、TTFT 或生成结束时间，TPS 不可用 |

## 示例

输入 3,212，读取 72,704，写入 0，输出 279。首 Token 等待 2,465 ms，流生成 3,679 ms，消息完成用了 6,145 ms。Hit 为 95.77%，TPS 为 75.84。整个 Turn 可能包含多次这样的响应。
