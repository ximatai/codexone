# 传输策略与连接诊断

本变更统一 Codex 客户端的传输能力诊断和账号池上游传输策略，减少 WebSocket 与 HTTP 配置不一致造成的重试、延迟和误导性提示。

## 背景

Codex 客户端可以声明并尝试 Responses WebSocket。账号池的 `upstreamTransport` 同时决定上游连接和原生下游 WebSocket 是否可用。两者不一致时，客户端会先收到 405，再重试并回退 HTTP，造成延迟和误导性重连提示。

## 目标

- 管理台准确展示当前上游传输和下游 WebSocket 能力。
- 发现客户端能力与服务端策略冲突时给出可执行建议。
- 传输切换复用宿主维护工具的备份、排空、重启、验收和回退边界。
- 后续支持下游 WebSocket 与上游 HTTP 的受控桥接，减少客户端配置对部署方式的依赖。

## 边界与取舍

`pool.json` 由宿主机以只读方式挂载到网关。管理页面不能直接写文件或自行重启容器。第一阶段只修正能力诊断并准备维护向导协议。切换动作必须由宿主维护工具执行，不能由管理请求绕过排空和备份。

第二阶段再评估下游 WebSocket 到上游 HTTP 的桥接。桥接需要逐轮创建 HTTP/SSE 请求，不能宣称支持原生 WS 的会话级续接语义，必须单独标识和验收。

## 验收

- HTTP 上游的兼容性报告返回 `upstreamTransport=http` 和 `responses.websocket=false`。
- WebSocket 上游的兼容性报告返回 `upstreamTransport=websocket` 和 `responses.websocket=true`。
- 管理台显示上游方式和下游 WS 能力。
- 传输切换失败保留原配置、原镜像和独立备份。

## 相关文档

[验收任务](tasks.md) · [账号池配置](../../reference/account-credentials.md) · [协议规范](../../reference/specs/protocol.md)
