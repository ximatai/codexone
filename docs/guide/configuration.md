# 配置网关

配置自己的订阅账号池、模型和本地治理边界。

## 前提

先按[安装部署](linux-installation.md)初始化私有安装目录。所有秘密与运行配置保存在源码目录外，不提交 Git。

## 配置顺序

1. 编辑安装目录的 `secrets/pool.json`，参考 [pool.example.json](../../deploy/pool.example.json)。示例模型是占位符，须换成账号可用、客户端支持的模型。
2. 为对话模型设置视觉输入、托管图片工具能力和输入/输出估算费率。费率单位为每百万 token 的微美元；估算不是提供者账单，也不能换算订阅剩余额度。
3. 需要图片时配置 `imageGeneration` 的默认模型和图片模型列表，并单独授予 Key 图片权限。
4. 需要客户端模型元数据时，使用已审核的[模型 profile](../reference/model-profiles.md)，将文件放在私有 secrets 目录，配置容器内绝对路径。不要把真实模型基础指导提交到仓库。
5. 运行 `python3 compose-install.py run --rm gateway --check-config`。运行中的配置是启动快照，修改后按维护步骤重启。

安装工具生成独立管理员秘密和账号主密钥；二者与下游 Key 不可互换。默认数据/管理端口为 18080/18081，仅监听 loopback。管理公开 origin 必须与浏览器地址完全一致；默认部署使用 HTTPS。无域名时可显式选择[局域网 HTTP](linux-installation.md#局域网无域名)，接受明文风险。

可选出网代理设置 `CODEXONE_UPSTREAM_HTTP_PROXY`，只支持无认证 HTTP CONNECT，失败不直连回退；完整字段和约束见[配置参考](../reference/configuration.md)。

订阅 HTTP 大请求默认启用 zstd：可信配置 `upstreamRequestCompression` 为 `zstd`（默认）或 `off`，`upstreamZstdMinimumBytes` 为非负整数（默认 8,388,608），最终编码严格大于该值才压缩。单身份和账号池均支持；WS、第三方合约、compact、Images 与辅助接口不压缩。关闭后重启恢复明文 Content-Length；旧程序回退前删除新增字段。压缩使用 chunked，与官方客户端整包 Content-Length 存在兼容差异，真实上游尚待验收；415 在事件前仅同账号明文重发一次，其余失败不自动重放。详见[协议](../reference/specs/protocol.md#p10重试超时与外部错误)。

## 多账号额度分配

模型目录未保存调度策略，或策略为「继承服务配置」时，下面的配置决定新请求的默认调度方式。管理员可在[账号池](admin.md)切换为均衡、额度进度均衡、最早重置优先或主备模式，保存后应用于后续准入。切回继承会恢复启动配置。

在 `secrets/pool.json` 顶层加入 `"preferSoonestReset": true`，检查配置后重启生效。默认关闭。仅当多个账号都健康、没有可沿用的会话账号且在途请求同为最少时，网关才比较文字额度。两个账号分别还有 20 分钟和 3 小时重置时，若各周期都有余量，优先使用 20 分钟后重置的账号。

Debug 会话可以在账号详情的设置中为单个账号配置额度保留容量。该比例作用于 codex 主窗口和次窗口，达到保留线后账号不再参与新请求调度。普通管理视图只显示折算后的有效额度，不显示保留比例。原始额度快照、账本和费用统计保持不变。

额度快照缺失、过期或最近读取失败时，网关沿用原有均衡规则。原生生图和声明生图工具的请求不使用文字额度排序。可在「用量与诊断」的请求详情查看选路原因。该设置保存在可选本地扩展表中，回退旧版本不会改变已有账号表结构。

## 请求等待期限

在 `secrets/pool.json` 或单身份配置的顶层，可设置 `requestBodyIdleTimeoutSeconds`（正文读取空闲，默认 20 秒）及 `requestBodyTotalTimeoutSeconds`（上传总期限，默认 120 秒）。升级后可显式设置 `"requestBodyIdleTimeoutSeconds": 10` 以沿用旧的空闲期限。正文超时会返回 `408 request_body_timeout`。使用项目的 Nginx 模板时，代理自身的正文空闲期限为 30 秒。

`upstreamConnectTimeoutSeconds` 控制数据请求的上游 HTTP/WS 建连期限，默认 10 秒。各字段范围见[配置参考](../reference/configuration.md)。回退至不支持这些字段的版本前，需删除新增字段。

在 `secrets/pool.json` 配置 `executionTimeoutSeconds`（总执行期限）、`firstResponseTimeoutSeconds`（普通首响应）、`imageFirstResponseTimeoutSeconds`（原生生图首响应）及 `progressTimeoutSeconds`（无进展期限），单位均为秒。单身份配置也支持相同字段。

生图首响应默认 min(600, 总执行期限)，显式值不能超过总期限。普通首响应仍最多 120 秒，生图生成和编辑均使用独立值。例如总期限 1800、普通首响应 120、生图首响应 600、无进展期限 300。上传结束才开始首响应计时，总期限仍覆盖上传。客户端或反向代理若提前断开，更长网关期限无法保证请求完成。

配置检查通过后，按[维护步骤](backup-upgrade.md)重启生效，不支持在线修改。沿用原配置升级时，Images 首响应默认值也会改变；需要保留旧行为时显式填写原首响应秒数。回退旧版前删除 `imageFirstResponseTimeoutSeconds`，无需数据库迁移。

## 实例业务日

设置 `CODEXONE_BUSINESS_DAY_OFFSET=+08:00` 可使每日统计与 Key Token 限额按 UTC+08:00 零时换日。缺省 `UTC`；严格接受 `UTC` 或 `±HH:00`，范围 −12:00 至 +14:00，零偏移规范化为 UTC。非法值在配置检查时失败；启动日志记录规范化值。仅支持整小时固定偏移，不支持半小时时区或 DST。

Compose 安装可在安装目录 `.env` 增加 `CODEXONE_BUSINESS_DAY_OFFSET=+08:00`，再用 `python3 compose-install.py up -d` 重建网关容器；直接运行二进制则设置同名环境变量。环境是唯一来源，修改并重启立即生效，不需迁移或应用命令。当前限额从已有准入重算，不补偿额度；已准入执行窗口保持。UI 使用服务端偏移；滚动 24 小时、订阅窗口、保留时长和 Key 到期 UTC 日期不变。

## 相关文档

[管理面板](admin.md) · [账号凭证](../reference/account-credentials.md) · [图片](images.md)
