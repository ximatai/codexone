# v1.26.68 客户端协议与长会话诊断

将普通请求与模型发现使用的内置版本更新为 0.177.4，沿用显式配置及较新可信目录版本的优先级。识别旧 CCodex 的 ccodex-internal 标识以保留传输指纹。验证普通 Responses、独立 compact 和 WebSocket 转发保留客户端提供的 client_metadata.originator，网关不向正文合成该字段。

增加有界请求形状和失败诊断，用于区分大正文、内联图片、工具数量、压缩失败、WebSocket 超限或连接终止。仅记录固定分类和数量区间。保持授权、硬绑定与执行屏障，保留客户端窗口及前缀顺序。

验收覆盖合成 HTTP、compact、桥接和原生 WS 请求、尺寸边界、缓存及会话归属的相关既有回归。同步[协议规范](../../reference/specs/protocol.md)。无 schema 或配置迁移，旧二进制可按现有回退流程使用同一配置及数据。

## 相关文档

[协议规范](../../reference/specs/protocol.md) · [验收任务](tasks.md)
