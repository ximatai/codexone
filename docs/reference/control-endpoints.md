# Desktop 辅助控制接口

列出 Desktop 辅助控制接口与认证、转发和容量边界。

允许列表见下表；协议边界见 [P27](specs/protocol.md#p27开放协议透传)。仅接受启用的托管 Key；单身份也须启用 managedKeys。辅助请求不创建生成 intent，不消费 Key 请求、token、费用配额。

## 允许路由

| 方法 | 路径 |
|---|---|
| POST | `/backend-api/codex/alpha/search`、`memories/trace_summarize`、`realtime/calls`、`safety/arc`（后三项同前缀） |
| GET / POST | `/backend-api/codex/thread/goal/get` |
| POST | `/backend-api/codex/thread/goal/set`、`/backend-api/codex/thread/goal/clear` |
| GET | `/backend-api/codex/agent-identities/jwks`、`/backend-api/wham/agent-identities/jwks` |
| POST | `/backend-api/codex/analytics-events/events`（本地 202） |

未列路径返回 404，不派发上游。

Realtime 仅覆盖创建 POST 转发。当前不会返回客户端提取 call ID 所需的 Location，后续 sideband WebSocket 未接入，完整语音建连不在支持范围。

## 转发与资源边界

POST `/backend-api/codex/analytics-events/events` 本地返回 202 `{}`。其他允许路由只派发一次，保留原始查询串、正文和 Content-Type；wham 使用提供者同名绝对路径。单身份使用其可信配置的上游 origin，账号池使用经过验证的账号认证；均不继承客户端认证、Cookie、任意内部头或 hop-by-hop 头，不重定向，仅发送前连接建立可在原期限内重试；发送后不重放。

请求硬限制 8 MiB，所有辅助正文（包括小正文）计入数据服务的 64 MiB 共享租约预算；Content-Length 在读取前申请，chunked 增量申请。超限 413，预算不足 503；沿用不接受压缩请求体的边界（415）。响应在提交下游之前有界收集，最多 16 MiB，超出 502。2xx/3xx 状态与正文原样回传（不跟随重定向）；安全响应头允许 Content-Type、Content-Encoding、Vary、Cache-Control、ETag、Last-Modified、Retry-After、x-codex-turn-state，并剥离 Connection 指定的成员。错误按 P27 脱敏处理，不回传任意提供者正文或 Cookie。

传输层最多保留 `dataConnections + 16` 条已接收连接，为饱和控制舱壁返回 HTTP 429 留出固定16条余量；普通 HTTP/原生 WS 连接限制为 `dataConnections`（默认128，8—1024），共用总连接 owner 关闭回收。每个数据服务持有控制舱壁：全局 8、每 Key 4，不排队，超限 429 control_capacity_exhausted / Retry-After: 1；许可在成功、错误、超时、取消、断开时幂等释放。正文读取与数据入口共用 `requestBodyIdleTimeoutSeconds` 空闲期限（默认 20 秒）和 `requestBodyTotalTimeoutSeconds` 总读取期限（默认 120 秒）；可写连接在正文超时返回 408 JSON 后关闭；辅助派发（含选账号与刷新）总期限 60 秒，memories/trace_summarize 为 300 秒，覆盖首包和完整响应。超时 504 只表示结果未知；关闭并等待本地上游任务，不证明提供者停止执行，不重放。

账号池应用用例复用生成路径的凭证准备/刷新，实际选择时复核 Key revision、启用/到期、账号状态与凭证有效期；按亲和、活跃生成数、账号 ID 排序，不创建生成 intent。辅助 5xx 仅冷却同账号/端点（服务内最多 1024 项、最长一小时）；429 不猜测为端点级，保留账号级配额保护，401 保留当前凭证认证屏障。凭证准备完成后在存储选择点读取最新单调截止；纯冷却导致无候选时返回 503 与适用 Retry-After。凭证版本变化后的迟到账号级结果不影响新凭证，派发不重试。

软位置与续接来源由数据服务分别维护，均按 Key 隔离、保存摘要，各最多 1024 项。软位置与续接来源的单调空闲期限均为四小时。成功查找续接来源会刷新期限与淘汰顺序。未命中和冲突查询不刷新。软标签包括 thread-id、session-id 及既有旧头。每次成功准入刷新随请求提供的有效标签。优先级最高的标签跟随本次账号，其余共享标签首次设置或过期后才更换账号。查询本身和准入拒绝不续期。辅助请求不更新这些标签。来源状态由提供者实际返回。同一状态在不同账号被观察到时，标为冲突。

正常停机时，网关在监听和账本写入结束后尝试在同一事务中写入 v19 的两张可选一次性交接表。普通会话偏好只写 session_affinity_handoff，强归属及冲突标记只写 turn_state_handoff。恢复时各自校验，普通偏好损坏不影响强归属。缺少配套强归属表时丢弃遗留的普通偏好。交接有独立的 750 毫秒等待预算。只保存尚有效的摘要、账号身份或冲突标记，以及剩余秒数。下一次启动在接单前消费并删除表。交接窗口为一小时，并扣除停机经过时间。意外退出、写入失败或错过窗口都可能丢失记录。快照恢复和标准降级流程清除交接表。

已知 turn-state 约束候选账号。对象授权、draining 资格、当前 Key、模型与账号条件仍各自校验。未知、已知过期、冲突和所属账号不可用均在派发前以 503 `continuation_owner_unavailable` 拒绝。管理台和限频日志保留固定细分原因。缺失记录无法区分从未观察、已淘汰或未成功交接。辅助端点冷却和强引用冲突均不得触发换号或删除状态重放。可信 single 部署可以原样转发未知有效 token。软历史和会话偏好可按既有健康规则回退。

HTTP JSON/SSE 回传首输出前观察的有界非逐跳 x-codex-turn-state。Responses 的成功上游 HTTP 响应还回传单个有效 openai-model，值为最多 128 字节的 ASCII 模型标识。客户端所见目录版本、账号级额度和 WS 握手元数据沿各自边界处理。HTTP→WS 把本次请求明确状态转入 client_metadata；原生 WS 仅首条 create 可兼容握手状态，后续消息只用自身字段，载体冲突/重复/畸形状态在 intent 前拒绝。上游 response.metadata / codex.response.metadata 事件接受字符串或非空数组首元素中的有效字符串，沿用有界校验，其他形状忽略；每个有效状态均记录来源，包括 WS 轮次外转发的事件，只有每个执行首个有效事件状态可用于返回头；普通事件内容继续透传，JSON 聚合只返回终态。SSE 已提交头后不能补头；原生 WS 已升级不能追加 HTTP 头。不提前上游连接、不注入跨轮缓存状态。thread/goal 等辅助 body 原样转发；官方 App Server JSON-RPC 字段不构成这些 HTTP 端点的路由契约，不据此推断 owner。

状态头先在原始载体上验证，重复、超长或声明为逐跳成员的状态返回 400，不能由转发过滤变成无状态请求；有效状态优先占用既有 32 个 x-codex 头中的一席。WS 握手状态无效时拒绝升级；首条 create 的状态畸形或与握手冲突时，记录拒绝并尽力发送带 status 的标准 error 帧，不建立上游或创建 intent。HTTP SSE 与 WS 共用 metadata 状态提取规则；SSE 头已提交仍记录事件状态来源，供后续明确续接使用。

结构化控制日志每进程最多 16 条/60 秒，只含固定路径类别、Key ID、账号 ID、状态和耗时；realtime/calls 只记录状态与耗时。超时日志的 504 是进程内结果未知证据，不产生持久执行/恢复责任或 schema 变更。诊断限额可能抑制单次日志，不能作为完整审计账本。

合成验证：`python3 scripts/verify_control.py --binary rust/gateway/target/debug/codexone`（包含真实 60 秒期限）；Rust 网关的 `managed_process::directory_rates_and_control_health_survive_normal_entry_points` 另验证账号池控制请求、冷却与正常生成入口的联动。入口注册在 `verify.sh --backend`。真实提供者路由的可用性、错误形状与 Desktop 体验仍须部署后使用授权账号验收；本地合成证据不能替代它。

## 相关文档

[文档导航](../README.md)
