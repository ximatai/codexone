# 档位重放与缓存分析任务

本任务跟踪档位重放、准入和缓存分析的实现及验收。

- [x] 核对基线、现有档位和用量契约，比较其他网关的复现。
- [x] 验证档位更新、继承与当前模型及 Key 的权限边界。
- [x] 将可选本轮档位投影至账本与详情。
- [x] 在模型、Key、账号分析和趋势中提供缓存率及样本覆盖说明。
- [x] 同步规范并记录验证证据。

## 合成客户端验收

- [x] 完整重放依次覆盖 Astra、Luna、Terra、Sol 和切回 Astra。保留顶层 low，使用本轮选中档位校验当前模型。旧 Persistent 和 Ultra 更新保持线上原值与顺序。
- [x] 限制 Key 仍拒绝未授权的历史档位。只授权 Ultra 的 Key 不因此获准发送单独的 xhigh。模型拒绝仍在生效且超出模型许可范围的 Persistent 更新。
- [x] 同一连接的父聊和侧聊分别继承各自上一条可信响应。跨模型及跨 lane 引用返回上下文不可确认，未派发上游。
- [x] 管理用量 API 在可信续接中独立返回 pinned 顶层 low 与本轮选中值。详情分别显示两个值，省略选中字段的旧记录显示未记录。

定向验证使用 `cargo test --locked --manifest-path rust/gateway/Cargo.toml -j 2 four_model_effort_replay_preserves_lane_and_key_boundaries_in_usage` 及 `npm --prefix web test -- src/features/usage/UsageDetail.effort.test.tsx`。测试用本机临时目录、随机端口和合成上游。

## 相关文档

[变更提案](proposal.md) · [验证约定](../../development/verification.md)
