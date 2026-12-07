# 按 Key 请求 Fast 服务档位

管理台可以为单个托管 Key 开启 Fast，同时显示请求档位和上游实际档位。新建 Key 和已有 Key 默认关闭。

开启时，普通 Responses 生成在 HTTP、HTTP→WS 桥接以及原生 WS 上游请求中使用 `service_tier=priority`。关闭时沿用客户端字段。预热、压缩、图片生成及静态身份沿用现有行为。Fast 由上游决定是否接受，网关不自动改写上游拒绝或重试。

复用 Key 修订、审计和用量字段。首页今日 Key 汇总和 Key 详情提供开关，在途请求按准入快照标识已请求 Fast。历史以可信终态的实际档位确认 Fast；未报告时显示未确认。沿用现有费率和 Token 统计。

新增 Key 元数据字段为可选 JSON 成员，无数据库迁移。旧版忽略此字段及其运行效果，使用旧版写入 Key 设置可能丢失该开关。

## 相关文档

[管理面规范](../../reference/specs/control-plane.md#按-key-请求-fast) · [协议规范](../../reference/specs/protocol.md) · [用量规范](../../reference/specs/usage.md)
