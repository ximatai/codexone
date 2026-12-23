# 客户端配置

为 Codex CLI 与 Codex Desktop 配置网关地址和独立设备 Key。

## 前提

已启用自己的订阅账号并创建 Key；将 Key 私下保存到环境变量 `CODEXONE_API_KEY`。从旧服务迁移时核对 provider、Key 和权限，旧会话不保证续接，详见[迁移指南](migration.md)。

```toml
model = "gpt-6.1-sol"
model_provider = "codexone"

[model_providers.codexone]
name = "openai"
base_url = "https://<网关域名>/backend-api/codex"
wire_api = "responses"
supports_websockets = true
env_key = "CODEXONE_API_KEY"   # 环境变量中放 CodexOne Key
requires_openai_auth = false
http_headers = { "x-openai-actor-authorization" = "codexone" }
```

| 配置 | 作用 |
|---|---|
| `name = "openai"` | 客户端按官方 provider 处理，启用远程压缩与独立搜索 |
| `supports_websockets` | 按网关的传输能力填写。纯 HTTP 网关应设为 `false`，避免 CLI 启动时尝试升级连接。配置向导会根据当前网关选择。 |
| `env_key` | Key 通过环境变量传给网关；不需要也不应使用 ChatGPT 登录 |
| `requires_openai_auth = false` | 必须为 false，否则下面的头失效 |
| `http_headers` 中的 `x-openai-actor-authorization` | 客户端本地开关：有非空值才声明内置生图（`image_gen`）与独立搜索工具，值任意 |

provider 名称和本地门控值是兼容设置，不代表官方授权；网关以 Codex 官方客户端标识和官方 OAuth 客户端 ID 访问上游，存在[条款与账号风险](../reference/compatibility.md)。

## 用 /status 查看本月费用

从 Codex CLI 0.178.0 起，可在「访问密钥」打开对应 Key 的详情，勾选「允许 CLI 查看月度费用」，按需填入参考预算并点击「保存 CLI 设置」。从「客户端配置向导」复制新片段，或在原来的 `[model_providers.codexone]` 中加入这一行。

```toml
usage_url = "https://<网关域名>/v1/usage/me"
```

使用与数据入口相同的可信域名，CLI 将发送该 Key。费用地址只支持 HTTPS 或本机回环 HTTP，普通局域网 HTTP 请先配置 TLS。重新启动 CLI 后使用 `/status` 查看。设置后 CLI 从网关获取此项用量，关闭时也请删除配置中的 `usage_url`。

这里显示当前 Key 按 UTC 自然月累计的文本 API 等值估算，最多延迟约 30 秒，图片、无法定价或缺用量的请求不计入。该金额不代表订阅账单。预算留空时无限额，设置后由支持的 CLI 提醒，超预算不会阻止网关调用。若历史已归档或无法定位，CLI 可能不展示费用，请到管理台的「费用分析」核对覆盖情况。

## CLI 0.171.0 的模型选择

示例中的 `model` 应填写网关已启用且该 Key 获准使用的模型。CLI 0.171.0 在未指定模型且使用内置目录时默认选择 `gpt-6.2-sol`。若网关只启用了 `gpt-6.1-sol`，保留示例中的显式配置即可；省略它可能使首轮请求返回 403。

如果希望 CLI 从网关目录选择模型，删除顶层的 `model`，在已有的 `[model_providers.codexone]` 段添加 `model_catalog_url = "https://<网关域名>/backend-api/codex/models"`。CLI 0.171.0 默认启用 API Key 模型发现；如果此前手动关闭过，请在 `[features]` 段将 `api_key_model_discovery` 恢复为 `true`。此路径已用 CLI 0.171.0 和合成目录验证。

## 会话和图片工具并发

Codex 可能在会话流收尾前发起原生图片请求。Key 的最大并发按实际在途请求计数，会话和图片共享这个上限。要允许一个会话和一个图片请求重叠，给该用途的 Key 至少两个并发名额。

## 局域网 HTTP

显式以 `--lan` 安装后，只需把上面的 `base_url` 换成安装器打印的地址，例如 `base_url = "http://192.168.1.10:18080/backend-api/codex"`；IPv6 示例为 `http://[fd00::10]:18080/backend-api/codex`。其余 provider、Key 和工具配置保持相同。先阅读[明文风险](../operations/tls-proxy.md#局域网-http-风险)，不要通过端口转发公开此地址。

HTTP SSE 与 `ws://` 入口由同一来源网段规则保护。2026-11-01 已用 Codex CLI 0.165.0 在局域网 HTTP 下验证 HTTP 与 `ws://` 接入、Key 认证及来源网段收窄；真实账号转发与 HTTPS 部署走同一网关路径，由 HTTPS 部署的真实验收覆盖。其他客户端版本仍以实际接入结果为准。

## 注意

- `http_headers` 必须写在 `[model_providers.<名称>]` 段内。TOML 中一行属于其上方最近的段，写在文件末尾会被其他段吸收并被忽略。
- 改配置后需彻底退出 Desktop（含托盘）并新开会话，工具在会话开始时注册。
- 只把带门控头的 provider 指向 CodexOne 或同类网关。网关不会把这个头转发给上游提供者（见[协议规范](../reference/specs/protocol.md)）；不要把带这个头的配置直接指向官方端点。
- Key 需开通对应图片模型（如 `gpt-image-2`）才能生图。默认使用内置目录；CLI 0.171.0 可按上文显式启用网关目录发现。

## 排查

内置生图不可用时，在新会话中让模型“不执行操作，列出全部工具名，包括 exec 中声明的嵌套工具”：

- 列表中没有 `image_gen__imagegen`：客户端没有声明工具，请检查上面四项配置，请求不会到达网关。
- 有该工具但调用失败：查看管理台用量中 `gpt-image-2` 记录及其失败原因。

## 相关文档

[文档导航](../README.md)
