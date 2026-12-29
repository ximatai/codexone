# Debug 模式与隐身 Key

在管理台通过低可见度指令开启短时 debug 模式。模式开启后沿用现有管理 API URL，服务端根据 debug Cookie 扩展可见范围。隐身 Key 仍参加鉴权、并发、Token 限额、账号调度和内部账本，普通管理视图与统计默认排除它们。

## 设计

Key 的 `stealth` 属性在创建时确定，既存 Key 默认为普通 Key。普通管理 API 对隐身 Key 返回统一的不可见结果。debug 模式由已认证的 admin 会话、CSRF 和服务端验证的隐藏指令共同开启，生成短时 HttpOnly Cookie。Cookie 只表达服务端已授予的 capability，不携带可直接修改的布尔值。debug capability 绑定当前进程并在重启后失效。

所有管理统计使用统一可见性范围。普通范围过滤隐身 Key，debug 范围包含隐身 Key。内部账本、额度保护和审计始终保留完整记录。debug 开启、关闭和隐身 Key 操作继续写入审计记录。

## 实时首页

普通与 debug 订阅按授权范围分别持有快照。共享系统、账号、存储的完整区块，保留其新鲜度。仅当存在 debug 订阅时追加采样。授权撤销或到期关闭原连接，重连重新鉴权。验证同会话授权替换、并发订阅、最后一人离开和普通视图隔离。无数据库变更，回退到上一提交后实时首页仅提供普通视图。

## 相关文档

[验收任务](tasks.md) · [Key 治理](../../guide/key-governance.md) · [管理面规范](../../reference/specs/control-plane.md)
