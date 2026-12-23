# Responses SSE 忽略纯空白心跳

有些兼容上游在 `response.created` 后发送 `event: keepalive`，其 `data:` 仅含空格或 Tab。当前解码器将该 payload 交给 JSON 解析并中断后续输出。

在 Responses HTTP 上游的完整 SSE 帧中，先按既有方式拼接全部 `data:` 行，再识别纯 ASCII 空白 payload。无事件名或事件名为 `message`、`ping`、`keepalive` 时，按传输心跳消费该帧。其他显式事件名携带空白数据时报告无效事件，保留失败信号。有效多行 JSON 按原样解析，非空畸形 payload 继续失败。`[DONE]`、完整帧边界、事件和流的字节限额及可信终态的要求沿用现有规则。

建议在协议规范的首响应和进度规则中明确这类心跳不下发、不更新语义进度或计时，在上游媒体类型和 SSE 边界规则中说明完整帧拼接、空白判定与显式事件的例外。主聊天统一更新规范。此变更无需数据库或配置迁移，回退恢复此前对纯空白心跳的处理。[传输与执行协议规范](../../reference/specs/protocol.md)

## 相关文档

[验收任务](tasks.md) · [兼容上游行为参考](https://github.com/Wei-Shaw/sub2api/pull/9601)
