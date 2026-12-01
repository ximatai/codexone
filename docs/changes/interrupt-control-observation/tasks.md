# 中断确认的协议观测任务

记录名称识别的实现和验收。

- [x] 识别两种确认名称，同步协议规范。
- [x] 验证协议观测、未知扩展及原生 WebSocket 中断续接。

2026-12-01，macOS arm64、Rust 1.96.0。Responses 测试 16 项通过。网关构建及 `verify_client_protocol.py` 回环通过，覆盖终态前后确认、定向控制单次派发、同连接续接和账本。

独立复核与提交前复验通过。名称识别只进入协议观测，三个 1009 回归通过。官方 CLI 0.172.0 的原生 WebSocket 工具调用与 v2 压缩续接通过。按 alpha.13 源码构造的 HTTP 和原生 WebSocket 报文验证了协商头透传、无序号增量及两轮独立结算。真实 alpha 客户端和 Windows Desktop 长会话带图未验收。

## 相关文档

[提案](proposal.md)
