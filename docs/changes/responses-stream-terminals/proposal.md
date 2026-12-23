# Responses 流内失败分类与中断原因

已关联到执行的 `response.failed` 继续沿当前协议交付。结算读取嵌套的 `response.error` 并复用提供者错误分类，保留显式 401 的优先级，识别明确额度错误和现有固定诊断子类。HTTP 200 表示流传输已建立，不能作为内层错误的状态。对普通失败和无有效结构化证据的终态沿用通用拒绝分类。`response.incomplete` 的 `interrupted` 同时保留在线上终态和本地失败原因。

仅在首事件已满足现有明确拒绝证明时，允许使用终态的鉴权或额度分类和重置提示更新账号健康。后续失败仍核对已有用量，账号健康与预热窗口继续遵守现有阶段约束。启用流的 HTTP 状态、WS lane 归属、输出屏障、终态脱敏和未知执行的责任延续 P06/P10。提供者消息不进入账本。

## 规范同步建议

- 在 [P10 和提供者错误](../../reference/specs/protocol.md)补充 HTTP SSE、原生 WS 和 HTTP→WS 桥接的可信嵌套失败分类，显式 401、传输状态、拒绝证明与账号健康适用范围。
- 在同一规范补充终态保留 `incomplete_details.reason=interrupted`，该情况继续以未完成核对用量；重放与 owner 契约继续遵循 P06。

## 验收与回退

合成上游覆盖明确额度、显式 401 优先、普通失败、输出后失败的用量及调用次数、原样中断原因。账本继续以 `upstreamIncompleteReason=unspecified` 写入中断，只在中断时附加固定布尔字段 `upstreamInterrupted=true`。旧版忽略该字段并按既有原因读取，新版用量读侧将明确标记投射为 `interrupted`。旧记录中的 `unspecified` 保持原义，SQLite schema 和恢复流程沿用原契约。

## 相关文档

[任务](tasks.md) · [用量规范](../../reference/specs/usage.md)
