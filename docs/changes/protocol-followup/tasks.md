# 验收任务

本任务验收网关对 Codex CLI 0.180.0 及当前主线协议的边界和诊断展示。

- [x] 验证受控 Codex 请求头不会进入上游，允许的会话头仍会保留。
- [x] 验证 WebSocket 连续轮次保留 `previous_response_id`，并在工具集变化时完整传递新工具集。
- [x] 验证兼容性报告返回协议诊断字段，管理页能显示诊断摘要。
- [x] 增加 Responses Lite 工具包、显式空 tools 和 Astra namespace 的合成回归覆盖，并确认现有 response.incomplete 终态与 usage 回归仍在。
- [ ] 增加 HTTP、SSE、原生 WebSocket 和桥接路径的 Retry-After 交叉传输验收。现有 Lite 验收已覆盖 HTTP、SSE、桥接和原生 WS 的工具包与续接路径。
- [ ] 运行 Rust 网关定向测试、前端类型检查、构建、lint、格式检查和文档检查。Rust 检查待 CI 或安装工具链的环境执行。

## 相关文档

[变更提案](proposal.md) · [协议规范](../../reference/specs/protocol.md)
