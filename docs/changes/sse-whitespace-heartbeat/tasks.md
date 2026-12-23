# 验收

验证 Responses HTTP 上游的纯空白心跳，以及其前后的协议与结算边界。

- [x] 使用 wire 测试验证分块、纯 ASCII 空白与非 ASCII 空白、多行 JSON、显式失败及 `[DONE]` / EOF 边界。
- [x] 使用 Responses 协议测试验证心跳不生成 Observation，且终态证据仍按原顺序交付。
- [x] 在真实网关 `POST /v1/responses` 使用合成 HTTP 上游验证正文、终态、`[DONE]` 和用量结算。

2026-12-23 在 macOS arm64 使用 Rust 1.96.0。wire 和 Responses 的锁定依赖测试分别通过 16 和 22 项。锁定依赖构建的网关通过 `scripts/verify_protocol.py`，覆盖本地 HTTP 上游与临时 SQLite 账本。实测范围为本机合成流量。

## 相关文档

[变更提案](proposal.md)
