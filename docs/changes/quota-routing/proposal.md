# 按额度重置时间选择账号

落实[路由治理讨论](../../requirements/account-routing-governance.md)中健康账号之间的排序，并在请求详情解释选择。依据[身份与路由 I20](../../reference/specs/identity.md)、[用量 U10](../../reference/specs/usage.md)和[管理面](../../reference/specs/control-plane.md)。

订阅池可显式设置 `preferSoonestReset`。默认关闭。保留强归属、软亲和、健康、并发及最少在途优先级，只对并列文本请求候选比较已持久化的最新 Codex 周期。预热可建立连接，参与相同排序。原生图片、声明图片生成和内部额度预热不参考文字额度。可用账号优先于明确耗尽的账号，短长窗均可用时取最近重置。并列组中任一数据不可靠则整体退回稳定打散。无需增加网络调用，不改变冷却、硬限额、故障重放、未知执行或结算。

已准入请求仅在 admission JSON 增加可选固定选路原因，供用量详情查询。无 schema 变更，不写额度原文。回退前删除新增配置项，旧记录不补算原因。

## 相关文档

[验收任务](tasks.md) · [配置](../../guide/configuration.md)
