# Codex 协议跟进

对齐 Codex CLI 0.180.0 及当前主线源码中的受控请求头策略，并在现有模型目录诊断中展示网关实际支持的 Responses 协议能力。跟踪 0.181.0-alpha 系列时，补强 Responses Lite、Astra 工具包和终态重试语义的回归边界。

## 变更

- 客户端提供的 `x-codex-installation-id` 和 `x-codex-routing-hint` 不再转发到上游。它们属于服务端控制字段，不能由下游客户端伪造或改变路由。
- 窗口、父线程、turn state 以及其他已支持的会话字段继续按原策略转发。
- 模型目录兼容性报告增加协议诊断，展示客户端版本、HTTP/SSE/WebSocket、轮次续接、增量工具集、压缩、预热和 usage 能力。
- 增加连续轮次在保持 `previous_response_id` 的同时变更工具集的回归覆盖。
- 保持 `additional_tools`、`custom_tool_call`、`custom_tool_call_output` 和 `collaboration` namespace 的结构，不因默认字段或缓存规范化改变上游请求。
- 保持显式空 `tools` 与缺省 `tools` 的区别，带 usage 的 `response.incomplete` 按终态结算。

## 取舍与影响

这是网关边界收紧，不改变公开的 Responses 请求形状。使用真实服务端签发的受控路由信息仍由网关内部处理。旧客户端若发送这两个字段，会继续得到正常响应，但字段会被丢弃并计入协议扩展诊断。

## 相关文档

[验收任务](tasks.md) · [协议规范](../../reference/specs/protocol.md) · [客户端协议跟进](../../development/client-protocol-watch.md)
