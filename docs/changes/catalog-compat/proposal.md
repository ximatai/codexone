# Codex 模型目录兼容

[模型目录 P16](../../reference/specs/protocol.md#p16受控模型目录) 原先要求旧字段，导致 [CLI 0.180.0 内置目录](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/models-manager/models.json) 的 15 个条目逐个导入均失败。按[客户端解析规则](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/openai_models.rs#L1171-L1210)接受新模板及旧指令，保留原始资料与既有容量限制。明确下发输入类型，避免缺省时客户端自动启用图片。模型或 Key 未授权的视觉能力不可通过目录扩大。

[客户端主线](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/codex-api/src/responses_headers.rs#L11-L24)优先采用整表提示。根据实际可见的完整目录和单行分别计算本地标识。超过自动发现容量时省略可选单行标识，不裁剪目录。普通生成和原生连接握手提供整表提示，隔离上游版本。无完整目录时不提示。提示不授予权限，不改变准入、会话归属、重试或结算。

无需 schema 迁移。旧程序不能读取仅有新模板的资料。降级前恢复兼容的私有快照和模型目录（含停用项及历史），或恢复升级前的完整备份。不得自动把模板复制为旧字段或修改原快照。

## 相关文档

[验收任务](tasks.md) · [模型资料](../../reference/model-profiles.md)
