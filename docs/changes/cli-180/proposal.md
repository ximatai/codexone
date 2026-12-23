# Codex CLI 0.180.0 兼容性

用[官方 Codex CLI 0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0)和回环合成上游验收，固定提交 `cc8ab2ea5654c15673ca3095fee461c88429a0c3`。

[上游 #68618](https://github.com/openai/codex/pull/68618)将待发送文本计入轮前压缩阈值。先完成含工具往返的一轮，使已用量低于阈值。下一轮的长输入应先触发远端压缩 v2，压缩请求应保持已完成历史的顺序，待发送输入应仅出现在压缩后的生成中。核对引用边界、分派与结算，并补验状态读取和 exec 新增参数。使用 HTTP、HTTP→WS 和原生 WebSocket，沿用已有工具、压缩、HTTP framing、回退及零分派费用查询检查。

通过资格验收后可更新[请求指纹 P28](../../reference/specs/protocol.md)和[模型发现](../../reference/specs/control-plane.md)共用的内置版本。继续使用现有配置和 schema v19，回退时随程序恢复先前内置版本。终态、解析、账号故障切换及自动重放沿用现有契约。

## 相关文档

[验收任务](tasks.md) · [客户端协议跟踪](../../development/client-protocol-watch.md)
