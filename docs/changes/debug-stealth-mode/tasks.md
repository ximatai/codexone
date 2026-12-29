# 验收任务

本任务验证 debug 模式和隐身 Key 的可见性、Cookie 生命周期、统计过滤与资源保护。

- [x] 在现有管理页面的低可见度文本框输入指令，可以开启和关闭 debug 模式。
- [x] debug capability 绑定 admin 会话，具备 HttpOnly、短时过期、CSRF 和服务重启失效特征。
- [x] 普通管理 API 不返回隐身 Key，debug Cookie 下沿用同一 URL 返回隐身 Key。
- [x] 隐身 Key 可以正常请求，仍计入 Token 限额、并发限制、账号调度和内部账本。
- [x] 普通统计、首页、用量、费用、性能、客户端活动和提醒排除隐身 Key，debug 模式可查看。
- [x] 直接猜测隐身 Key ID 不泄露存在性，审计记录保留且仅在 debug 范围展示。
- [x] 完成 Rust 定向测试、前端测试、构建和文档检查。项目沿用 metadata_json 兼容存储，因此无需 schema 迁移。
- [ ] 完成浏览器验证和完整运行时验收，待 CI 或隔离环境执行。

- [ ] 验证实时双快照、连接撤销与活动数据隔离。

## 相关文档

[变更提案](proposal.md) · [协议规范](../../reference/specs/protocol.md)
