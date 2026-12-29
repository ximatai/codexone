# 传输策略与连接诊断任务

记录传输能力诊断、宿主切换向导和后续桥接验收结果。

- [x] 修正兼容性报告，使下游 WebSocket 能力跟随实际 `upstreamTransport`。
- [x] 管理台展示上游传输方式。
- [x] 前端类型检查、格式检查和模型目录测试通过。
- [x] 增加宿主维护工具的传输切换命令，复用排空、备份、重启、健康检查和回退。
- [x] 合成私有安装 fixture 覆盖传输切换成功和启动失败恢复。
- [x] 现有客户端配置向导按网关能力生成 WebSocket 配置片段。
- [ ] 管理台增加客户端与服务端能力冲突诊断，并区分反代升级未验证。
- [ ] 评估并验收下游 WebSocket 到上游 HTTP 的桥接。

## 相关文档

[提案](proposal.md) · [账号池配置](../../reference/account-credentials.md) · [管理接口](../../reference/specs/control-plane.md)
