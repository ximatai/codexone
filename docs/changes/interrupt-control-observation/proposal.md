# 中断确认的协议观测

将 `response.interrupt.accepted` 和 `response.interrupt.failed` 识别为已知控制事件名称，使协议观测列表聚焦新扩展。确认帧沿用既有路由，终态及用量仍由已有证据决定。

复用 Responses 契约和原生 WebSocket 回归，验证名称识别、确认帧前后顺序、单次派发和结算。无配置或 schema 变化，可直接回退。

## 相关文档

[协议规范](../../reference/specs/protocol.md#协议扩展的解释边界) · [任务](tasks.md)
