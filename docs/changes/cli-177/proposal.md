# Codex CLI 0.177.3 兼容性

按[客户端跟踪](../../development/client-protocol-watch.md)对齐[协议 P10、P16](../../reference/specs/protocol.md)、[管理面](../../reference/specs/control-plane.md)和[用量](../../reference/specs/usage.md)。

- 模型发现默认使用 0.177.3，保留显式覆盖。沿用动态 profile，验证新模型的推理、持续工作预算等资料，不预置模型、费率或账号权限。
- 按[客户端转换](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/protocol/src/openai_models/reasoning_effort.rs)将线上 disabled 对应到策略 persistent，覆盖顶层、更新项、历史和准入事务。受限请求不接受客户端直接发送 persistent。Ultra 由客户端解析，按实际发送值授权，不额外授予 max。保留原始请求和账本值。
- 识别流精简头。仅在缺少明确状态时为已知限额错误补客户端状态，不据此放宽结算、改变冷却或重放。用合成请求验证跨传输恢复边界。

无 schema 变更。回退前移除新增档位的 Key 规则、模型限制及内联目录值，保留降级前备份。真实账号可见性及主线客户端冷却时间单独验收。

## 相关文档

[验收任务](tasks.md) · [档位策略](../../reference/specs/protocol.md)
