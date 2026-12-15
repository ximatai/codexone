# 档位重放与缓存分析

Codex 会保留用于缓存的顶层档位，并按输入顺序重放档位更新。切换模型时，旧更新可能属于旧模型。本轮请求应以最后可解释的更新、可信续接继承或顶层值观察用户所选档位。档位分析应保留 Key 对全部已知档位的限制，并且仅在可确认早期更新已被覆盖时把它从当前模型校验排除。未知或不透明输入仍拒绝需要限制的请求。

原始顶层档位继续保存于 admission JSON，本轮选中档位为新可选字段。它描述请求内容，不代表上游实际推理。模型、Key、账号及时间趋势按同时有可信缓存和输入计数的样本加权汇总，保留真实零缓存，缺少分母时返回空值。

分别验收换模型、Persistent、Ultra、侧聊、历史续接、档位拒绝及旧记录、缺失计数与分组趋势。沿用现有 SQLite schema，无迁移、回填或回退前置步骤。模型管理页与目录数据由对应变更负责。

## 相关文档

[协议规范](../../reference/specs/protocol.md) · [用量规范](../../reference/specs/usage.md) · [CLIProxyAPI #9083](https://github.com/router-for-me/CLIProxyAPI/pull/9083) · [sub2api #9445](https://github.com/Wei-Shaw/sub2api/pull/9445)
