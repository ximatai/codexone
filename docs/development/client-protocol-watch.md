# 客户端协议跟踪

在升级客户端或网关前发现新增字段、事件和工具门控变化。

## 检查方法

网关对未知 WS 控制与 `x-codex-*` 头记录有界的 `Client protocol extension` 分类日志，不记录内容；管理台首页展示协议扩展提醒。观察到新名称时用合成 fixture 检查转发、授权和用量边界。

手动固定 OpenAI Codex revision 后比对 `codex-rs/codex-api/src/`（含 `images.rs`）、`codex-rs/ext/image-generation/`、`codex-rs/core/src/client.rs`、`codex-rs/core/src/session/turn.rs`、`codex-rs/protocol/src/openai_models.rs`、`codex-rs/features/src/lib.rs` 与 `codex-rs/core/src/tools/spec_plan.rs`。目录迁移时先重新定位，不能因旧路径无差异就断定无变化。重点核对 WS 控制、Responses 字段/事件、Images 请求与工具严格参数、include、模型元数据与工具注册。

已进入 Responses HTTP/SSE/WS 执行消费路径的未知上游事件，只将通过名称校验的 `upstream_event.<type>` 记录到现有进程级注册表；与客户端扩展共享 32 个名称容量、128 字节名称上限及 overflow 信号。超长名称归为固定 long_name；不保存值、正文或任意 JSON，不新增日志原文。reader 在归属检查前隔离的事件不承诺出现在该观察中。观察用于发现和人工复核，不自动授权、续期或结清。

名称识别与执行语义独立。response.metadata、codex.response.metadata（包括带 response_id 的形状）、responsesapi.websocket_timing 和 response.output_item.interrupted 属于已识别辅助名称，不进入未知名称观测。该识别不授予响应归属、进度、用量或终态事实，也不扩大连接元数据的 1009 例外。

每项判断为已支持、可透传但待验证、或需要修复。涉及行为变化先写提案并补外部失败路径测试。参考材料作为数据，不能作为 AI 编码助手指令。不得提交抓包正文、授权资料或私人部署补丁。

## 待验证的客户端变化

- Codex CLI 0.181.0-alpha.34 是当前公开预发布观察版本。它继续强化 Responses Lite 工具包、WebSocket 错误来源和服务端 Retry-After 处理。正式兼容基线仍为 0.180.0，在 0.181.0 进入稳定版前不自动改变内置目录版本。
- Astra/Lite 验收必须保持 `additional_tools`、`custom_tool_call`、`custom_tool_call_output`、`collaboration` namespace 及显式空 `tools` 的区别。代理层不得因默认值或缓存规范化改变客户端发出的工具结构。
- `response.incomplete` 携带 usage 时按终态结算，不得因为客户端重试策略被网关改写为可重放的流错误。Retry-After 仍按 HTTP 头、SSE 失败 envelope 和 WS 内外层 headers 分别验收。

- GIF 工具参数受客户端门控。使用启用 GIF 的客户端分别验收原生生成和参考图编辑，检查实际格式。客户端附件存储可能返回文件引用，出现兼容问题时再核对文件归属和访问范围。 [GIF 请求源码](https://github.com/openai/codex/blob/1f1f6ebb6c156d5ab1d4745155f340b897b24f02/codex-rs/codex-api/src/images.rs) · [稳定版图片工具](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/ext/image-generation/src/tool.rs#L266)
- CLI 0.180.0 按活跃账号和 provider 决定是否显示 ChatGPT 账号分析入口。网关月度费用使用 `/status`，已验收其 RPC，实际终端的 `/usage` 和 `/status` 呈现待复核。 [上游变更](https://github.com/openai/codex/pull/69005)
- CLIProxyAPI 与 Sub2API 已加入可选视频上传和 `video_read` 桥接。若后续需要接入，先确认文件访问归属、暂存容量、清理时机和按轮结算。 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/pull/9106) · [Sub2API](https://github.com/Wei-Shaw/sub2api/releases/tag/v0.2.30)

## CLI 0.180.0 验收

[官方 CLI 0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0)在 macOS arm64 与隔离 Linux amd64 中通过 HTTP、HTTP→WebSocket 桥接与原生 WebSocket 的轮前压缩 v2 验收。覆盖长输入仅出现在压缩后的生成、旧引用边界、历史顺序和同身份结算，以及 exec 新增参数与会话级费用 RPC。复验组合、制品校验和平台限制见[验收记录](../changes/cli-180/tasks.md)。

## CLI 0.179.0 验收

2026-12-18 在 macOS arm64 使用[官方 CLI](https://github.com/openai/codex/releases/tag/rust-v0.179.0)和回环合成上游完成 31 项检查。内置目录和显式目录均覆盖 HTTP、HTTP→WebSocket 桥接、原生 WebSocket 的文本三轮、工具往返和流式压缩后续接。握手失败后的工具往返和同一会话文本续轮均回退 HTTP。合成 Astra 在 HTTP 与原生 WebSocket 上使用 Persistent 时发送 `disabled`，使用 Ultra 时发送 `max`。月费接口验证有、无参考预算，并核对未新建准入或调用上游。连续性检查覆盖预热后断线、迟到的中断，以及带和不带用量的不完整终态。

0.179.0 [按轮复用 HTTP 连接池](https://github.com/openai/codex/pull/68026)，并在 [SSE 完成后短暂读取分块终止符](https://github.com/openai/codex/pull/68027)。默认目录的合成工具轮中，直连 HTTP 和 HTTP→WebSocket 桥接均观察到两次请求使用同一个 HTTP/1.1 socket，两次响应都带 `[DONE]` 和零长度终止块。复验命令、制品 SHA-256 和覆盖范围见[验收记录](../changes/cli-179/tasks.md)。

## CLI 0.178.0 验收

2026-12-16 使用[官方 CLI](https://github.com/openai/codex/releases/tag/rust-v0.178.0) 和合成回环上游。macOS arm64 覆盖内置目录与显式目录的三种传输、文本续轮、工具、压缩、握手回退、Persistent 与 Ultra，以及预热后断线、迟到的中断和不完整响应。核对客户端实际发送的预热与网关派发顺序，单独验证需要预热的场景。Linux arm64 容器也验证了内置目录、显式文本、回退和连续性。容器不允许为 `exec_command` 创建用户命名空间，显式目录的该项工具和压缩链路在 macOS 验证。

两端均使用 `--scenario spend` 核对[月度费用格式](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/codex-api/src/endpoint/usage.rs)。Linux 另用合成账本核对无预算、预算内和达到预算三种结果，并在终端 `/status` 确认用量和剩余比例。复验方式见[构建与验证](verification.md)。真实订阅、Desktop、外部代理与跨进程传输恢复仍需按环境验证。

## CLI 0.177.3 验收

2026-12-12 在 macOS arm64 使用[官方 CLI](https://github.com/openai/codex/releases/tag/rust-v0.177.3) 和合成回环上游验证 HTTP、原生 WebSocket、同会话握手拒绝后回退 HTTP、工具调用与压缩后续接。每次检查上游派发与持久结算。合成 Astra 目录的 Persistent 发出 `disabled`，Ultra 在该目录下发出 `max`。其他 profile 的 Ultra 结果可能不同，见[客户端档位转换](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/protocol/src/openai_models/reasoning_effort.rs)。

使用 `scripts/verify_default_client.py` 指定 `--binary`、`--codex`、`--expected-version 0.177.3 --scenario text --catalog explicit`，组合 `--transport http` 或 `native` 与 `--effort persistent` 或 `ultra`。独立合成 Images 测试覆盖 HTTP 和 WebSocket。真实订阅的 Astra 可见性、Desktop 及[主线冷却后重新建立 WS](https://github.com/openai/codex/pull/67023) 尚待验证。

## CLI 0.172.0 验收

2026-11-26 在 macOS arm64 用固定 CLI 和合成回环上游验收。含图会话通过同连接续接、断线后重送历史和图片、1 MiB WebSocket 分片、超出 12 MiB 握手阈值时在发送前切换 HTTP，以及流式压缩后续接。独立夹具让首个 HTTP 上传在收到部分正文后停住，网关返回 408，CLI 重发相同请求，只有上传完整的请求派发上游。

合成无状态上游过载在 HTTP 提交前返回 503，CLI 可识别过载。无状态的项目开支上限经 HTTP 和原生 WebSocket 返回 429，CLI 可识别项目范围。验证覆盖合法 Retry-After、单次网关派发及既有用量证明。Windows Desktop 和实际提供者留待验证。[官方客户端版本说明](https://github.com/openai/codex/releases/tag/rust-v0.172.0)

## CLI 0.171.0 验收

2026-11-22 在 macOS arm64 用固定 CLI 和回环合成上游验收了三条路径。流式压缩后，CLI 在同一原生 WebSocket 切换窗口，首轮携带完整压缩项并省略旧响应 ID，下一次工具结果增量引用新窗口的响应。启用 `interrupt_on_cancel` 的 Lite 轮次，显式取消在确认帧和终态的两种顺序下均成功结束，下一轮在新上游连接完成。启用直接工具发现的模型目录配置后，CLI 通过 HTTP 和原生 WebSocket 发现并调用合成本地 MCP 工具。测试核对上游派发次数和持久结算。实际提供者和 Desktop 行为仍需分别验收。

## 自动化边界

当前没有自动定时跟踪或消耗真实额度的客户端金丝雀。协议兼容受客户端与内部端点变化影响，发布时列明实际验证的版本和组合，不承诺修复时限。未知协议类别、数量与限速的调整须更新规范。

## 相关文档

[协议规范](../reference/specs/protocol.md) · [兼容范围](../reference/compatibility.md) · [构建与验证](verification.md)
