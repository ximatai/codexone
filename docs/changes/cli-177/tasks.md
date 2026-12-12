# CLI 兼容验收

记录模型发现、推理授权和客户端协议的验证范围。

- [x] 模型发现、目录、Key 与事务校验，保留线上原值。
- [x] 受限档位、续接撤权、流精简头及限额错误回归。
- [x] 0.177.3 合成回环、管理台和文档检查。
- [ ] 真实订阅模型可见性、Desktop 和主线冷却恢复验收。

2026-12-12 在 macOS arm64 使用 Rust 1.96.0 验证 config、responses、execution、governance、maintenance、quota-jobs 与 gateway。通过管理台类型检查、lint、模型、Key、用量及活动相关测试。官方 CLI 与合成上游的验证范围见[客户端跟踪](../../development/client-protocol-watch.md)。未连接真实订阅。

## 相关文档

[变更提案](proposal.md) · [验证约定](../../development/verification.md)
