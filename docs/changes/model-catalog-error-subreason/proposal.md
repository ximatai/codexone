# 模型目录拒绝子原因

Codex CLI 0.175.0-alpha.20 识别模型目录拒绝的 `model_not_in_accessible_catalog` 子原因。网关脱敏错误时，仅在提供者 `code` 为 `model_not_found` 且 `subreason` 精确匹配该枚举值时保留字段。

沿用现有错误封套、状态码、重试提示、拒绝证据和结算。未知值、畸形值及其他错误中的子原因按现有规则过滤。无配置或数据库变化，回退后恢复原有脱敏字段。

验收覆盖 HTTP 400、SSE 终态、允许枚举及非法组合。

## 相关文档

[任务](tasks.md) · [协议规范](../../reference/specs/protocol.md) · [官方 CLI 改动](https://github.com/openai/codex/pull/65356)
