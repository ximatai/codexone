# 数据上传与上游建连期限

接收带图或长上下文的 HTTP 请求时，上传停顿可能触发网关的 `408 request_body_timeout`。在账号池和单身份的私有 JSON 中增加可选字段 `requestBodyIdleTimeoutSeconds` 和 `requestBodyTotalTimeoutSeconds`，分别控制 1—120 秒的读取空闲与 1—600 秒的上传总期限，默认 20/120 秒。显式空闲期限不能超过总期限，省略时取 20 秒与总期限的较小值。两项覆盖数据入口普通与暂存正文读取。

有进展后发生的读取停顿在原 10 秒期限触发 408。默认 20 秒给上传恢复留出余量，仍短于 Nginx 模板的 30 秒正文空闲期限。部署者可显式写 10 秒以沿用原行为。验收覆盖停顿 11 秒恢复后完成，以及继续停顿约 20 秒时返回 408。

数据面到上游的 HTTP 和 WebSocket 建连共用可选 `upstreamConnectTimeoutSeconds`，默认 10 秒，允许 1—60 秒，仍受调用方的总执行期限和取消约束。HTTP 包括 TCP、代理 CONNECT 和 TLS，WebSocket 还包括 HTTP Upgrade。保留原派发与重试规则。下游请求头、原生 WebSocket 接入、管理和账号认证仍使用各自的期限。

现有配置可直接升级，修改后重启。无数据库迁移，回退旧版本前删除新字段。复用慢上传演练，以合成请求验证默认值和显式值，确认超时请求没有上游派发或执行记录。

## 相关文档

[执行协议](../../reference/specs/protocol.md#p13受控单身份-http-配置契约) · [任务](tasks.md)
