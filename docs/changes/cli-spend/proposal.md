# CLI 费用查询与运行诊断

基于费用分析页，让管理员按 Key 开启 Codex CLI 的月度估算查询。日常排查需要同时看清模型可用性、冷却原因和订阅额度消耗。沿用[用量](../../reference/specs/usage.md)、[身份](../../reference/specs/identity.md)、[协议](../../reference/specs/protocol.md)和[管理面](../../reference/specs/control-plane.md)的已有边界。

## 范围

- 接入向导按网关已配置的传输能力生成 `supports_websockets`。真实 CLI 在 HTTP 入口误启用此选项时会发送无法升级的握手。用 Key 选项的只读布尔字段告知向导，无需网络探测。旧网关省略字段时沿用原有片段。
- 对齐 [Codex 0.178.0](https://github.com/openai/codex/releases/tag/rust-v0.178.0) 的发现和普通请求版本。保留原生客户端和显式指纹。验证 Astra 指导、Persistent 预算、压缩计量、过载与传输切换。保持授权、消息次序、续接归属和未知执行屏障，不跨账号重放。
- 每枚托管 Key 默认关闭。管理员用修订号独立设置 CLI 费用查询和可选的月度参考预算。仅在数据入口接受该 Key 的 GET /v1/usage/me，按 [CLI 解析契约](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/codex-api/src/endpoint/usage.rs) 返回单一 UTC 自然月内已计价文本的 API 等值美元估算。禁止传入查询对象或时间。无支持时返回 404，容量不足可重试。管理员的本机订阅成本、自定义单价与该查询隔离。预算仅供提示，不参与准入。
- 管理台按账号比较当前额度周期内相邻时段的单位消耗，使用已有快照与同账号账本。历史只保留本周期，不跨重置拼接。缺少连续样本、用量或可比模型时展示限制。无法识别的网关外使用始终可能影响结果。
- 在模型页区分配置、发现、Key 权限、路由候选、近期成功及失败证据。沿用已有冷却与选路策略，无上游探测，不因短暂故障删改目录。

管理台分开显示已生效的 CLI 授权与预算草稿，保存或撤销 CLI 设置保留普通编辑草稿。

## 数据与回退

沿用 schema v19。Key 元数据增加可选设置，旧数据缺省关闭。旧版忽略新增设置，重写 Key 时可能丢弃设置，回退时移除客户端 usage_url。只读查询复用受容量、超时、取消和存储压力保护的 reader，不增加后台轮询。无费率或凭证迁移。排除 Files、视频上传与自动重放。

## 相关文档

[验收](tasks.md) · [套餐费用分层展示](../cost-dashboard/proposal.md)
