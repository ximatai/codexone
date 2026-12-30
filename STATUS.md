# 项目状态

公开能力范围、已知限制和后续方向的简明入口。

## 版本与能力

当前稳定版本为 **[v1.26.88](https://github.com/ximatai/codexone/releases/tag/v1.26.88)**（2026-12-30），核心数据库 schema v19。镜像发布在 GHCR `ghcr.io/ximatai/codexone`（Linux amd64），附来源证明。也可以从源码构建。

v1.26.86 支持在上游未声明 `imageGeneration` 时手动配置图片能力，保存继续使用 revision 冲突保护，且不会自动授权 Key。已有能力声明的在线配置向导保持不变。

v1.26.87 已完成本地验证，新增 Debug 账号保留容量。正式发布后请按升级指南排空请求并核验备份，普通管理视图不显示保留比例。

v1.26.88 修复订阅额度百分比的界面显示，统一为整数，计算和调度精度保持不变。

v1.26.85 支持单订阅账号离线迁移，并支持在管理台在线启用图片模型配置，配置立即对新请求生效，并在热更新期间保持统一的图片并发上限和当前模型费率。升级前请排空请求、核验独立备份并保留原镜像摘要。

v1.26.85 增加单订阅账号离线迁移 CLI。管理员可以导出加密迁移包，在另一台服务器通过交互式密码或受控 `--password-fd` 导入。导入使用目标 master key 重新封装凭证，默认拒绝覆盖和重复导入。见[升级指南](docs/guide/backup-upgrade.md)和[变更提案](docs/changes/account-migration/proposal.md)。

v1.26.83 增加短时 debug 模式和隐身 Key。隐身 Key 默认不参与普通管理列表、统计、提醒和实时首页，debug 连接使用独立实时快照。请显式升级并同步宿主工具，升级前排空请求、核验独立备份并保留原镜像摘要。

v1.26.82 改进多轮会话的账号粘性和正常重启后的偏好恢复，重构模型管理、发现与更新及历史对比。请同步本版宿主工具并显式升级，回退时使用新版工具清理两张交接表。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.82)、[发布验证](https://github.com/ximatai/codexone/actions/runs/51738627671)和[升级指南](docs/guide/backup-upgrade.md)。

v1.26.81 将模型列表放在管理页首屏，新增可选的额度进度均衡，支持临近自动用卡时优先调度。请显式升级。回退至旧版前，若已启用新策略，请先切回继承服务配置并核对历史快照兼容性。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.81)、[发布验证](https://github.com/ximatai/codexone/actions/runs/51707584031)和[回退指南](docs/guide/backup-upgrade.md)。

v1.26.80 在发布前用声明的正式来源镜像验证备份、升级和同卷回退。已启用空闲升级的标准安装可从 v1.26.79 自动切换，更早版本需按[升级指南](docs/guide/backup-upgrade.md)显式升级。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.80)和[发布验证](https://github.com/ximatai/codexone/actions/runs/51621987761)。

v1.26.79 在直连 HTTP 大请求上传完成后归还共享正文额度，让长时间生成期间的其他请求可以使用这部分容量。管理台更新图表、图标、路由和数据查询依赖。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.79)和[发布验证](https://github.com/ximatai/codexone/actions/runs/51610858385)。

v1.26.78 支持批量调整模型的账号范围，兼容 Codex 指令模板，并更新首页额度布局和管理台暗色主题。若已使用仅含新模板的模型资料，降级前请恢复兼容目录和私有快照。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.78)和[发布验证](https://github.com/ximatai/codexone/actions/runs/51593587303)。

v1.26.77 更新内置兼容版本至 Codex CLI 0.180.0，修复 Responses SSE 空白心跳中断响应的问题，并细分流内账号限额和中断原因。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.77)、[发布验证](https://github.com/ximatai/codexone/actions/runs/51288401260)和[客户端协议跟踪](docs/development/client-protocol-watch.md)。

v1.26.76 修复 SQLite WAL 模式下的离线回退核对，并兼容 systemd 219 的升级定时服务。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.76)、[发布验证](https://github.com/ximatai/codexone/actions/runs/50947049599)和[升级指南](docs/guide/backup-upgrade.md)。

v1.26.75 支持标准 Compose 空闲时自动升级到已声明兼容的正式镜像，并提供手动检查和切换入口。现有部署首次需手动升级并配置宿主定时任务。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.75)、[发布验证](https://github.com/ximatai/codexone/actions/runs/50598500123)和[升级指南](docs/guide/backup-upgrade.md)。

v1.26.74 可在正常停机后交接近期已验证的续接来源，将空闲期限延长到四小时，并细分续接拒绝原因。首次从旧版升级仍无法交接旧进程中的续接状态。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.74)、[发布验证](https://github.com/ximatai/codexone/actions/runs/50301326821)和[升级指南](docs/guide/backup-upgrade.md)。

v1.26.73 将内置兼容版本更新到 Codex CLI 0.179.0，并统一桌面侧栏底部两个按钮的悬停区域。已在 macOS arm64 和 Linux amd64 用官方 CLI 检查合成工具轮、压缩续接、连接复用及月度费用。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.73)、[发布验证](https://github.com/ximatai/codexone/actions/runs/50257170391)和[接入指南](docs/guide/client-setup.md)。

v1.26.72 支持用已存资料重新启用模型、调整账号范围和诊断路由。首页、Key 详情与用量页统一显示 API 等值费用及计价覆盖，费用分析默认按订阅周期展示。回退到旧版前，所有模型（含停用项）须改为自动或单账号。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.72)、[发布验证](https://github.com/ximatai/codexone/actions/runs/50044495399)和[升级指南](docs/guide/backup-upgrade.md)。

v1.26.71 在首页显示套餐价值摘要，新增独立费用分析页、额度效率比较和模型诊断。内置兼容版本更新到 Codex CLI 0.178.0。管理员可按 Key 开启 CLI 月度费用查询，默认关闭，参考预算仅用于提醒。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.71)、[发布验证](https://github.com/ximatai/codexone/actions/runs/49704867285)和[接入指南](docs/guide/client-setup.md)。

v1.26.70 新增套餐成本与 API 等值费用比较、额度预测和 Key 异常提醒。宿主备份脚本修复在线目录分类，新增组件检查与合成恢复演练。旧安装请按[备份指南](docs/guide/backup-upgrade.md)同步宿主脚本。v1.26.69 未发布。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.70)、[发布验证](https://github.com/ximatai/codexone/actions/runs/49465688991)和[费用说明](docs/guide/faq.md)。

v1.26.68 将内置客户端兼容版本更新到 0.177.4。管理台可按 Key 核对模型目录体积和档位，区分顶层请求档位与本轮选中档位，查看缓存命中率及在线备份清单。离线备份轮换需在宿主机单独启用。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.68)、[发布验证](https://github.com/ximatai/codexone/actions/runs/49446908620)和[备份保留说明](docs/guide/backup-upgrade.md#宿主机备份保留)。

v1.26.67 统一模型发现与普通请求的内置客户端版本基线，保留较新的可信快照版本、显式配置和原生客户端标识。路由模拟会按模型与 Key 的共同许可预选推理档位。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.67)、[发布验证](https://github.com/ximatai/codexone/actions/runs/49115548270)和[模型排查指南](docs/guide/faq.md)。

v1.26.66 修复了维护工具在 Docker CLI 26.1.4 下无法停机、在 Compose 2.27.1 下无法执行离线备份和配置检查的问题。从 v1.26.65 或其候选版升级时，请一并更新 Compose 模板、启动脚本和维护工具。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.66)与[升级指南](docs/guide/backup-upgrade.md)。

v1.26.65 支持在管理台选择账号池调度策略和模拟选路，按客户端、模型或账号分析性能与故障，暂停新请求并查看排空进度。标准 Compose 安装新增维护工具。见[发布说明](https://github.com/ximatai/codexone/releases/tag/v1.26.65)和[验收记录](docs/changes/pool-insights/tasks.md)。

v1.26.64 对齐 Codex CLI 0.177.3 的模型发现和 Persistent 推理档位。订阅池可选按额度重置时间为负载相同的候选账号排序，默认关闭。用量页新增选路原因、首 Token 和首段正文耗时，并支持按模型或账号对比性能。见[发布说明](CHANGELOG.md)。

v1.26.63 支持在管理台首页和 Key 详情按 Key 开启 Fast，默认关闭。请求历史区分请求档位与上游报告的档位。见[发布说明](CHANGELOG.md)。

v1.26.62 为管理台首页 Token 输出速率新增「近 7 天」和「今日」切换。见[发布说明](CHANGELOG.md)。

v1.26.61 为管理台加入暗色模式，在 HTTP 正文超时诊断中记录声明大小区间，并保留 Codex CLI 可识别的模型目录拒绝子原因。见[发布说明](CHANGELOG.md)。

v1.26.60 将数据 HTTP 正文读取的默认空闲期限延长至 20 秒，开放上传空闲、上传总期限和数据面上游建连期限的启动配置，并将 Responses WebSocket 中断确认归入已知协议观测。见[发布说明](CHANGELOG.md)。

v1.26.58 对齐了 Codex CLI 0.172.0 对无状态上游过载和开支上限的错误识别。网关分别返回 503 和 429，并保留原始错误码和有效的重试提示。见[发布说明](CHANGELOG.md)。

v1.26.57 修复了原生 Images 从扁平 SSE 聚合为非流式 JSON 时的逐图元数据归属。每张图现在携带自己的生成 ID 和图片元数据。见[发布说明](CHANGELOG.md)。

v1.26.55 是首个正式发布的 Rust 后端版本，支持从 v19 数据卷升级，补齐了订阅池续接状态归属与 WebSocket 迟到输出检查。上一个 Swift 正式版保存在 [Swift 归档分支](https://github.com/ximatai/codexone/tree/archive/swift-v0.26.53)。

v0.26.53 支持在模型目录查看和编辑已启用文本模型的费率，并在首页今日 Key 汇总展示估算费用。见[发布说明](CHANGELOG.md)。

v0.26.52 在首页并排展示今日 Key 用量占比与 Token 输出速率，管理页面的版本化 JS/CSS 使用长期缓存，HTTPS 反代模板支持静态资源 gzip。见[发布说明](CHANGELOG.md)。

v0.26.51 改进大 Responses 正文预算和跨 Key 排队，补充超时诊断，支持显式启用短时加密暂存。暂存默认关闭。正式镜像通过了原生 Linux amd64 的 768 MiB 混合容量验证。见[发布说明](CHANGELOG.md)。

v0.26.50 在 Responses WebSocket 握手中公布 12 MiB 消息阈值，实测 Codex CLI 0.170.0 可在上传前切到 HTTP，并在压缩后续接。首页订阅额度卡简化凭证到期展示。见[发布说明](CHANGELOG.md)。

v0.26.49 将数据请求上限提高至 64 MiB，改善 408/413 诊断，并为原生图片生成与编辑提供独立首响应期限。Linux 镜像通过 768 MiB 容器的三轮结构化大请求容量验证。见[发布说明](CHANGELOG.md)。

v0.26.45 将模型发现的客户端版本与旧 profile 解耦，支持发现 GPT-6.2，并可预览及确认更新已启用模型资料。数据面增加异常 HTTP 响应写入的连接级保护和有界诊断。见[发布说明](CHANGELOG.md)。

v0.26.44 在用量与诊断中显示被拒请求的模型、推理档位和原因，补充私有日志字段，并改善上游 429 的账号冷却。已验证 v18 自动迁移。见[发布说明](CHANGELOG.md)。

v0.26.43 在首页分别显示每把 Key 当天的输入和输出 Token，优化用量占比的悬停提示和数值单位，并简化请求详情中的 Key 名称与标识。见[发布说明](CHANGELOG.md)。

v0.26.42 简化首页额度卡的偏差和重置倒计时，优化用量与诊断页的筛选布局，并新增当前查询区间的 Key Token 占比。见[发布说明](CHANGELOG.md)。

v0.26.41 在首页展示每把 Key 当天最早和最近的请求时间，改进用量筛选中的 Key 名称，并记录长期测试 Key 的运维规则。见[发布说明](CHANGELOG.md)。

v0.26.40 支持从订阅账号卡片直接启停，停用时等待在途请求结束，等待期间可选择强行停用。账号列表按实际周期标注额度，用量与诊断新增按业务日查询的「今日」快捷范围。见[发布说明](CHANGELOG.md)。

v0.26.39 改进模型不可用的提示，统一首页主面板标题与输出速率图的留白，并在导航菜单底部加入 GitHub 仓库入口。见[发布说明](CHANGELOG.md)。

v0.26.38 支持启用或重新启用对话模型时同时设置推理档位。首次启用按美元／百万 Token 预填可编辑的参考费率。见[发布说明](CHANGELOG.md)。

v0.26.37 支持在模型目录调整已启用对话模型的默认推理档位与可选范围。客户端档位同时受模型和 Key 限制。核心数据库升级至 v18，旧版无法打开升级后的原库。见[发布说明](CHANGELOG.md)。

v0.26.36 优化首页小时输出速率图，延长模型候选刷新期限，并识别输出项中断事件。见[发布说明](CHANGELOG.md)。

v0.26.35 展示完整额度周期的实际历史和预测，未采集的区间留白，并加强发布检查。见[发布说明](CHANGELOG.md)。

v0.26.34 增加动态模型目录和 Key 推理档位配置，并从首页输出速率排除实际生图请求。见[发布说明](CHANGELOG.md)。

v0.26.33 修复窄屏用量页日期浮层遮挡，更新 Mantine 和 Swift 网络与日志依赖，并补齐 BoringSSL 许可正文。见[发布说明](CHANGELOG.md)。

v0.26.32 统一管理台截图隐私遮罩的样式，补充 Codex 协议、动画 GIF 和实时输出速率零值的回归，并更新部分前端及测试依赖。见[发布说明](CHANGELOG.md)。

v0.26.30 补充原生 WebSocket 的预热后重连、同连接迟到中断和双账号 429 归属回归，沿用 schema v15。见[发布说明](CHANGELOG.md)。

v0.26.29 在订阅账号详情展示近 24 小时和近 7 天的额外积分余额历史，升级至 schema v15。见[发布说明](CHANGELOG.md)。

v0.26.28 缩短主分支日常验证，收敛重复浏览器用例，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.27 统一镜像清单的 schema 版本来源，按风险选择开发验证和旧镜像验收，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.26 调整首页 Token 卡的量级单位和账号详情的积分余额显示，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.25 将已知响应元数据及 WebSocket 耗时遥测从未知协议观测中排除，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.24 调整首页额度趋势图例顺序，缩短 PR 验证等待，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.23 新增管理台截图隐私模式和账号额外积分只读余额，优化额度趋势、侧栏与选路诊断，沿用 schema v14。见[发布说明](CHANGELOG.md)。

v0.26.22 在首页提供今日准入拒绝明细，支持按固定原因分组筛选。从正常 v13 启动时自动迁移到 v14。见[发布说明](CHANGELOG.md)。

v0.26.21 在首页订阅额度卡展示额度历史与耗尽预测，沿用 schema v13。见[发布说明](CHANGELOG.md)。

v0.26.20 更新首页请求输出速率曲线，增加今日 Key 生图统计和管理抽屉入口，为在途请求和桌面侧栏加入过渡。沿用 schema v13。见[发布说明](CHANGELOG.md)。

v0.26.19 修正首页运行资源的曲线标题对齐，沿用 schema v13。见[发布说明](CHANGELOG.md)。

v0.26.18 把首页请求输出速率改为近 7 天小时趋势，并统一运行资源折线读数布局。沿用 schema v13。见[发布说明](CHANGELOG.md)。

v0.26.17 在启动时自动迁移符合条件的 v12 账本，先生成迁移前备份，再事务升级到 v13。升级与回退边界见[维护指南](docs/guide/backup-upgrade.md)。

v0.26.16 让首页近 7 个业务日的请求输出速率跨重启恢复。升级需停服备份并显式迁移。见[发布说明](CHANGELOG.md)。

v0.26.15 补充 Responses 首事件前失败诊断，区分鉴权拒绝、连接、握手与首事件前断开，关联准入凭证版本。见[发布说明](CHANGELOG.md)。

v0.26.14 在请求明细区分上游未完成，首页增加数据盘可用空间趋势与最新读数，并精简 Linux amd64 运行镜像。沿用 schema v12 和现有部署维护命令。见[发布说明](CHANGELOG.md)。

v0.26.13 将首页输出速率改为按已结算请求的端到端耗时计算，近期与日趋势展示中位数。协议观测移至首页运行资源下方，有记录时显示。见[发布说明](CHANGELOG.md)。

v0.26.12 更新首页实时概览，增加生图张数、结算输出吞吐、订阅额度时间参考线和 Linux 一分钟负载。管理推送中断时回退至 HTTP，数据库沿用 schema v12。见[管理面规范](docs/reference/specs/control-plane.md)与[发布说明](CHANGELOG.md)。

v0.26.11 改善 Responses 模型标识与重试提示、未知字段转发和原生 Images 的 JSON 与流式错误兼容。已验证真实 Codex CLI 的 PNG 生成和参考图编辑，以及 Desktop 手动压缩后的会话续接和工具调用。本次 Desktop 样本的压缩路由仍未确认。见[兼容范围](docs/reference/compatibility.md)与[验收记录](docs/changes/transparent-client-protocol/tasks.md)。

项目是个人自托管网关：管理自己的 ChatGPT/Codex 订阅账号，为自己的多台设备和工具分别发放 Key。已实现账号授权/刷新与额度观察、Key 权限/轮换/归档/全部模型范围、本地限额和用量诊断、Responses HTTP/SSE/WS 与桥接、预热/压缩、原生图片生成/参考图编辑、同源管理面板、快照备份和维护迁移；v0.26.2 起提供设备码授权、可选局域网 HTTP 模式与网关自动重启；v0.26.4 起提供订阅重置卡查看/确认使用/到期前自动使用，以及空闲 5 小时/每周配额窗口预热（均按账号默认关闭）。

v0.26.5 起重置卡自动使用支持分钟级提前量和有界分钟重试，未知结果沿原请求 ID 核对；v0.26.6 起上游过载统一递增节流并支持准入前有界等待，429 与认证屏障不变；schema 仍为 v11。

托管 Key 策略仅接受每日 Token 与最大并发，旧请求次数不换算；升级前须保存完整 bundle，写入新策略后不能原库回退至 v0.26.5 及更早版本，见[Key 回退前提](docs/guide/key-governance.md#兼容回退前提)。

从 v0.26.3 及更早版本升级须按[维护指南](docs/guide/backup-upgrade.md)停服备份迁移到 schema v11，v10 及更旧程序拒绝 v11。

上游订阅 HTTP 大请求新增有界 zstd 上传与 `off` 回退；响应事件前 415 仅同账号明文重发一次。版本号不变，Linux/真实上游及内存发布门禁见[验证记录](docs/changes/upstream-zstd/verification.md)。

v0.26.10使用 64 MiB 共享正文预算并保留 8 MiB 小请求余量，短时等待容量。GIF/SVG 沿图片权限与模型范围转发，原生显式 GIF/SVG 按实际格式头验收。真实格式和 Responses 图片工具可用性依赖提供者。SVG 作者输入与输出计入 Key 每日 Token 上限，费用覆盖独立展示。升级至 schema v12 需要显式迁移与升级前备份。详见[协议](docs/reference/specs/protocol.md)、[兼容说明](docs/reference/compatibility.md)与[维护指南](docs/guide/backup-upgrade.md)。

## 管理界面与 Token 治理

首页大数按万/亿/万亿展示并保留精确值提示，容量以进度条区分参考阈值与阻断上限；今日未归档托管 Key 的成功、失败、取消、执行中与结果未明汇总（仅今日有准入，停用状态明确标注）替换最近请求明细。大屏拓宽侧栏并合并运行状态，订阅额度窗口纵向展示已用比例、时间参考线和重置时间。仅在有事项时显示运行提醒。只读摘要新增成功、取消与在途计数，无 schema 变化。本机定向验证与平台边界见[验证记录](docs/changes/overview-summary/verification.md)。 首页账号入口现就地打开复用的详情抽屉，保留首页导航、滚动与历史恢复；详情按概览/自动化/设置分组，固定头部、按需读取配置并保留页签间草稿；账号设置只提供启用/禁用；手动使用重置卡仅保留各卡自己的使用按钮与确认；精简重复说明，由分组与数字列传达信息，保留异常和操作后果提示。首页大屏分为用量与实时请求主栏、订阅额度与资源侧栏。进行中请求以卡片显示，结束后移除。今日活跃 Key 按已观测 Token 降序，可按失败率进入当日诊断。Linux CPU 和两种内存的小时趋势使用进程内采样。见[首页验收](docs/changes/overview-operations/tasks.md)。

访问密钥默认筛选可用，“全部”包含已归档；列表精简为身份、权限、状态、用量与最近使用，详情抽屉统一查看与管理操作；Key配置仅每日Token上限与最大并发，单位切换保留数量；根据已观测Token阻止后续准入，不保证绝对封顶，旧请求次数不自动换算；用量摘要以Token为主，费用收至统计明细。凭证安全规则不变。

每日Token限制的验证与平台边界见[验证记录](docs/changes/daily-token-limit/verification.md)。

v0.26.7 起统一跨传输会话软亲和与双向协议元数据；真实续接 token 独立约束来源，未知状态明确拒绝；辅助 5xx 按端点隔离，429/401 保留账号级保护。契约与验收见[会话路由任务](docs/changes/session-routing-metadata/tasks.md)。

v0.26.8 起网关保留 JSON 对象键顺序，相同请求发往上游的正文稳定；真实提示缓存验收见[任务](docs/changes/preserve-json-key-order/tasks.md)。

上游 WS 大请求现按最终编码消息预检：独立 HTTP 调用超过 12 MiB 预先走 HTTP，原生 WS 超过同一 12 MiB 阈值沿既有路径拒绝，并识别响应生命周期开始前的 1009 未处理拒绝：独立 HTTP 请求单轮回退 `/responses`，原生 WS/连接续接无法等价时明确 413，不静默丢上下文。合成验证与真实上游待验收范围见[任务](docs/changes/upstream-ws-body-limit/tasks.md)；官方 Codex 的更高层仍可能重试未识别的 413，见[源码核查](docs/reference/compatibility.md#大请求错误的官方客户端源码核查)。

原生图片首响应期限从上传完成开始。v0.26.11 候选的非流式生成直接请求上游 JSON，仍可聚合提供者主动返回的普通图片 SSE。编辑请求继续使用既有媒体类型和完成事件映射。入站 HTTP 正文采用 10 秒无进度、120 秒总期限，可写连接超时返回 JSON。合成验证与真实格式边界见[慢上游任务](docs/changes/slow-upstream/tasks.md)。

Responses 首响应等待现从本机上传完成边界开始，总执行期限仍覆盖上传；大正文仅记录有界大小/耗时桶。合成验收和传输缓冲边界见[任务](docs/changes/first-response-after-upload/tasks.md)。


实例业务日已支持 `CODEXONE_BUSINESS_DAY_OFFSET`（UTC 或 −12:00 至 +14:00 整小时固定偏移），统一每日限额、统计与 UI，重启采用设置。半小时时区/DST 不支持，到期日期仍用 UTC。业务日窗口及恢复回退验证见[验证记录](docs/changes/business-day/verification.md)。

运行镜像限制 glibc arena 并设置 mmap/trim 阈值，Responses 解析后清空原正文并保留预算租约。发布流程在原生 Linux amd64 验证 768 MiB 下的合成混合容量，范围见[验证指南](docs/development/verification.md)。

首页实时概览默认开启。请求活动、请求输出速率及资源数据由共享快照推送，连接中断自动回退到 HTTP 轮询。范围为首页和首页账号抽屉。见[管理面规范](docs/reference/specs/control-plane.md)与[验收记录](docs/changes/admin-live-updates/tasks.md)。


## 已知限制

v0.26.10将订阅上游已知准入前 `unsupported_backend_parameter/400` 归为无效请求。私有诊断只记录固定字段类别，公开错误和协议限制延续既有契约。见[任务](docs/changes/parameter-rejection-diagnostics/tasks.md)。

- 单节点、单管理员；容器目标为 Linux amd64 Docker Engine。源码开发支持 Linux、macOS 与 Windows（WSL2）。
- 多账号选择机制已有实现，完整多账号路由仍需独立验收；用量和费用可为部分或未知，不用于对外结算或绝对封顶。
- 正文/图片恢复缓存尚未交付；不保证任意断线或重启后恢复已有输出，不自动重放可能已执行的请求。
- 内部协议可能变化。官方客户端标识与 OAuth ID 的使用可能违反提供者条款、触发风控或账号限制，详见[兼容与风险](docs/reference/compatibility.md)。
- v13 数据库需要支持 v13 的程序。回退到 v0.26.15 或更早版本时，使用升级前完整备份独立恢复并核对升级后的执行责任。见[维护指南](docs/guide/backup-upgrade.md)。
- 发版验证在 GitHub Actions 的合成环境中运行；真实订阅、客户端组合与具体服务器容量仍需各自部署验证。

## 路线图

- 重置卡使用与空闲窗口预热的真实订阅验收（需维护者在场确认）。
- [多账号路由治理](docs/requirements/account-routing-governance.md)与故障切换的完整兼容验收。
- [Key 自助查询](docs/changes/key-self-service/proposal.md)仍计划提供设备的日限额、到期时间和近期用量。CLI 月度估算只覆盖当月已计价文本。
- 管理台交互改进。
- 在可验证的客户端读取契约基础上评估有限恢复缓存。

仍有未完成验证的变更保留在[活动提案](docs/changes/README.md)，不因文档整理标为完成。

## 相关文档

[CHANGELOG](CHANGELOG.md) · [构建与验证](docs/development/verification.md) · [文档导航](docs/README.md)
