# 配置字段参考

索引环境变量、私有账号池文件和模型配置的约束。

## 环境变量

| 字段 | 含义 |
|---|---|
| `CODEXONE_DATA_PORT` / `CODEXONE_ADMIN_PORT` | 默认 18080/18081；0 为临时端口，非零端口不可相同 |
| `CODEXONE_DATA_DIRECTORY` | 核心库绝对目录；生产安装由卷和镜像入口提供 |
| `CODEXONE_ACCOUNT_POOL_CONFIG` | 私有账号池 JSON，与单身份配置互斥 |
| `CODEXONE_IDENTITY_CONFIG` | [受控单身份配置](../development/single-identity.md)，主要用于合成验证 |
| `CODEXONE_ADMIN_TOKEN_FILE` | 独立管理员秘密文件，非数据 Key |
| `CODEXONE_ACCOUNT_MASTER_KEY_FILE` | 独立 32 字节 hex 主密钥或私有 keyring |
| `CODEXONE_LISTEN_ADDRESS` | 空为仅回环；显式私有 IP 增加数据/管理第二监听，范围与拒绝规则见 [O12](specs/operations.md#o12基础进程与健康契约) |
| `CODEXONE_ALLOWED_NETWORKS` | 空为私有网段加回环；可逗号分隔 CIDR 收窄第二监听的来源，最多 64 项 |
| `CODEXONE_ADMIN_LIVE` | `on`/`off`，默认 `on`；首页只读推送开关，重启生效 |
| `CODEXONE_ADMIN_PUBLIC_ORIGIN` | 与浏览器地址完全一致的受信 origin |
| `CODEXONE_WEB_DIRECTORY` | 管理 SPA 目录，启动加载安全快照 |
| `CODEXONE_BACKUP_DIRECTORY` | 已存在的私有备份绝对目录；省略则不启用在线备份 |
| `CODEXONE_HTTP_BODY_STAGING` | `on`/`off`，默认 `off`。为已知长度的大 Responses HTTP 上传启用短时加密暂存，须配置数据目录 |
| `CODEXONE_UPSTREAM_HTTP_PROXY` | 无认证 HTTP CONNECT，空值直连，配置失败不绕过 |

## 账号池 JSON

参考[合成模板](../../deploy/pool.example.json)和[账号配置字段](account-credentials.md)。模型权限、价格和上限分别表达；未知字段拒绝。`modelProfilesFile` 指向已审核离线快照，格式见[模型 profile](model-profiles.md)。`clientFingerprint` 影响上游 Codex 标识，风险见[协议兼容](compatibility.md)。

`preferSoonestReset` 仅用于账号池，布尔值，默认 `false`。开启后按[账号选路规则](specs/identity.md)在并列候选中优先使用较早重置的可用额度。单身份配置不接受此字段。

`requestBodyIdleTimeoutSeconds` 控制数据入口 HTTP 正文的空闲期限，默认 20 秒，整数范围 1—120。`requestBodyTotalTimeoutSeconds` 控制上传总期限，默认 120 秒，整数范围 1—600。显式空闲值不得超过上传总期限，省略空闲值时取 20 秒与上传总期限的较小值。两项适用于账号池与单身份配置，启动时读取。正文超时诊断中的 `idle` 表示读取停顿，`total` 表示到达上传总期限。反向代理还可能独立中止上传，项目 Nginx 模板的 `client_body_timeout` 为 30 秒。

`upstreamConnectTimeoutSeconds` 控制数据请求的上游建连期限，默认 10 秒，整数范围 1—60。涵盖 TCP、代理 CONNECT、TLS 及 WebSocket Upgrade，仍受调用方的总执行期限与取消约束。OAuth、账号刷新和独立额度观测使用各自的客户端设置。

`dataConnections` 默认 128、范围 8—1024。`executionTimeoutSeconds` 总期限默认 600 秒（1—1800），`firstResponseTimeoutSeconds` 普通首响应 30 秒（1—120），`progressTimeoutSeconds` 进度空闲 60 秒（1—300）；显式阶段值不能超过总期限。原生 Images 的 `imageFirstResponseTimeoutSeconds` 独立设置首响应期限，默认 min(600, 总执行期限) 秒，显式范围为 1 至总执行期限；生成、编辑、流式与非流式共用，上传结束后起算，不继承普通首响应配置。总期限与进度空闲期限仍共用。`imageConcurrency` 默认 2（1—8）。这些值不是可用吞吐或内存承诺，须结合实际负载验收。

`upstreamRequestCompression` 接受 `zstd`（默认）或 `off`；`upstreamZstdMinimumBytes` 是非负整数，默认 8,388,608，最终编码严格大于才启用。单身份配置同样支持；只用于订阅合约最终 HTTP POST /responses。关闭开关后重启回退明文，旧程序回退前删除新增字段；协议边界与一次 415 协商重发见 [P10](specs/protocol.md#p10重试超时与外部错误)。

所有秘密文件必须满足对应 owner、普通文件、权限和大小校验。部署时用 `--check-config` 验证；它不建库、不调用认证服务、不证明账号可生成。配置启动后不热重载，修改需维护重启。

## 相关文档

[配置指南](../guide/configuration.md) · [主密钥](../operations/master-key-maintenance.md) · [图片字段](../guide/images.md)
