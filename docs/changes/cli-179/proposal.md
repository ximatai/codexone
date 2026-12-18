# Codex CLI 0.179.0 兼容性

使用[官方 Codex CLI 0.179.0](https://github.com/openai/codex/releases/tag/rust-v0.179.0)与回环合成上游验收。通过后更新[请求指纹 P28](../../reference/specs/protocol.md)和[账号模型候选发现](../../reference/specs/control-plane.md#key-归档与模型范围)共用的编译内置版本基线。沿用显式覆盖、可信快照版本优先级与原生客户端标识。

覆盖目录发现、HTTP SSE 终止及轮内连接复用、原生 WebSocket、桥接和握手失败回退、工具往返、压缩续接、档位及 CLI 月度费用。核对工具历史、流内失败与账号归属。原生上游调用受现有授权和未知执行屏障约束。

沿用 schema v19 和现有配置。回退恢复旧程序的内置版本。真实订阅账号、Desktop 和非回环代理需分别验收。

## 相关文档

[验收任务](tasks.md)
