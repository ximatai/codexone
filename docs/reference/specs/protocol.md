# 协议与执行规范

定义数据面端点、传输、容量、身份归属与执行失败语义。

- P01：网关必须经统一数据入口支持选定 Codex 客户端契约的 HTTP JSON/SSE、WS Responses 及独立 Images generation/edits；端点/别名/斜杠/错误 envelope 必须有显式契约测试，不能任意后缀转发。
- P02：允许组合必须按后端、客户端版本、端点、传输、模式、工具记录；background 及未支持控制/对象服务必须在 dispatch 前拒绝。warmup 与 compact 只有独立生命周期契约验证后开放，不得默认禁用核心客户端依赖再宣称兼容。
- P03：WS 必须先本地认证，再由首个有效 create 串行完成身份绑定；连接期间不得更换上游身份。后续 lane 必须符合该身份及当前授权；同 lane FIFO，跨 lane 总容量有限。
- P04：每个上游 WS 必须单 reader、串行 writer，控制分片/聚合大小、队列字节及条目，入口须在创建任务或入 actor mailbox 前取得容量。整连接拥塞必须有期限/关闭及每 turn 最终化路径。
- P05：所有任务、连接、continuation 必须有可验证的 owner、单次结束和取消/await 路径；下游静默断连也必须触发本地资源回收。关闭本地 socket 不得被表示为上游已停止执行或收费。
- P06：已可能发送/执行的请求不得透明重放。只有明确未执行证据才允许有界重试；固定归属的引用不得跨账号。EOF 不等于可信终态，错误不得伪装成功。
- P07：上游凭证必须由服务注入，剥离下游声明/凭证；actor 能力声明不得充当授权。服务器不得逐请求启动 Codex CLI，CLI 只能为外部测试客户端。
- P08：HTTP 请求/响应、SSE 事件、WS 帧/聚合、multipart、解压大小必须有公开硬限制；慢消费者、首消息、建连、首包、进展和总期限必须可分类诊断。

## P09：端点与执行模式

发布清单按“后端 × 客户端版本 × 端点 × 传输 × 执行模式”列验证组合。网关只对自身职责执行允许列表：认证与 Key/模型/视觉/图片权限、大小/期限/并发、能读取提供者存储状态的引用归属、执行模式控制、账本与可信用量。其他请求字段、input 条目、内容 part 及工具声明原样转发，由提供者判定；见 [P27 开放协议透传](#p27开放协议透传)。

| 能力 | 首版策略 |
|---|---|
| HTTP `POST /v1/responses` | foreground、普通 JSON/SSE；`background=true` 明确 400，不改写为 false |
| WS `/v1/responses` | `response.create`，default/named lane；同 lane FIFO、跨 lane 受控并行；整个连接同上游身份 |
| WS `generate:false` | 首版 Desktop 预热契约必验；单独 warmup 状态机，经适配器声明及验证后开放，不作为普通生成统计 |
| 文本与客户端 function tools | 支持所选 Codex 契约；网关不执行用户函数/CLI；每次客户端提交工具结果是新 turn |
| 图片输入/Responses image tool | 分别授权、限制和计量；仅开放已验证的模型与参数组合 |
| 独立 Images generation | 首版必含 `/images/generations`，兼容配置只增加经验证路径别名，不做任意后缀转发 |
| compact | 首版 Desktop 压缩契约必验，作为单独前台模式实现；输出先分类，含私有引用需绑定；其他未支持的后端明确拒绝 |
| 独立 Images edits | 首版支持已验证 Desktop 的参考图编辑；输入格式/图片与 mask 组合、参数和返回/流式事件列入契约，不能泛化为全部 Images 功能 |
| conversation、prompt 等服务端存储状态 | 无法证明归属，dispatch 前 400；web_search、tool_search、远端 MCP 等由提供者执行的工具声明透传，费用计入所用账号，不由网关执行 |
| 后台任务、steering、未实现的取消/控制事件 | 首版拒绝；只允许经过契约验证的 turn 级取消，否则采用连接级关闭策略 |
| GET/delete/cancel response | 不承诺公共对象服务；仅适配器拥有且不暴露给客户的核对接口可内部使用 |

扩展字段与未知事件不授予对象归属、用量或终态权，按原样转发给客户端。执行控制只认已知模式控制（generate、compaction_trigger、background），对象归属只来自 P27 定义的证据。

## P10：重试、超时与外部错误

默认无输出也不等于可重试。未发送请求可有限重选；适配器明确证明未执行的拒绝可按总 deadline/attempt 预算重试；已发送后断线/超时、已返回 ID 或语义输出一律不透明重放。跨账号还需全部引用无归属冲突且主体允许。旧凭证 401 只有明确拒绝未执行时，单飞刷新后最多重试一次；429 尊重 Retry-After，固定谱系不跨账号。一般重试有独立 attempt 和上游成本记录。压缩 HTTP 的输出前 415 协商失败是例外：同账号、同 attempt，以原唯一编码 Data 明文重发且仅一次，不计协商拒绝的健康惩罚或 unknown；400、其他状态、断开与超时不因此重发。

Rust 数据面 HTTP 在 TCP 建连失败后可在 `upstreamConnectTimeoutSeconds` 建连预算（默认 10 秒，1—60 秒）及执行总期限内退避重试，最多三次重拨。使用显式代理时始终拨同一代理。代理 CONNECT、TLS 和首次 HTTP 派发都在 TCP 建连成功后进行，三者的失败不触发拨号重试。取消也会结束退避等待。

排队、连接/TLS、响应头、首语义事件、活跃进展、下游写、总 turn 和连接寿命分别限时。下游连接关闭即使上游静默也必须触发取消；图片/思考可有较长 idle 策略，但不延长慢消费者期限。单调时钟用于 deadline，UTC 用于账期。

Responses HTTP 与上游 WS 的首响应期限从上传完成边界开始：HTTP 明文使用有 Content-Length 的定长流，zstd 使用 chunked 单帧流，每块最多 64 KiB。HTTP/1 定长上传在消费最后一块时启动，chunked 上传在消费 EOF 时启动；WS 在完整 frame 的 transport write future 成功后启动。这些本机边界允许传输、TLS 和 socket 缓冲仍持有尾部数据，不能据此确认提供者已收完。总执行期限仍从执行开始覆盖路由、连接及上传，未完成上传由总期限取消，沿用 execution_deadline_exceeded / deadline_exceeded；请求 frame 不引入独立上游五秒写期限，控制帧仍沿既有五秒期限。上传后静默由 execution_first_response_timeout 结束，首事件后的 idle 不变；早到事件不会被上传完成信号重置。取消沿既有路径关闭 I/O、最终化未知/取消，不重试或重放。复用唯一最终编码字节，不增加整份输入或压缩产物副本；压缩尾帧完全消费后才报告 EOF。2xx 响应头早于上传 EOF 时，压缩与明文均允许继续上传；压缩 owner 在 EOF 或 exchange 结束时关闭，非 2xx 仍立即停止，不能因 execute 返回响应头而取消成功请求的上传。初始化、worker 排队及压缩均计入总期限；415 明文重发沿用总期限，首响应期限以新定长上传完成为起点。

大于 8 MiB 的上传记录一次 info `Upstream request upload`，上传耗时截至发送完成（失败/取消则截至退出），独立进程级限额 16 条/60 秒。仅含 transport（http/websocket）、result（sent/interrupted）、size_bucket（at_most_16_mib/16_to_24_mib/24_to_32_mib/over_32_mib）与 upload_duration_bucket（under_1_s/1_to_10_s/10_to_30_s/30_to_60_s/at_least_60_s），无内容、身份、精确字节或耗时。HTTP 另含 content_encoding（identity/zstd）、wire_size_bucket（≤1、1–4、4–8、8–16、16–24、24–32、>32 MiB 的互斥固定桶）与 compression_duration_bucket（not_applicable/under_1_ms/1_to_10_ms/10_to_100_ms/100_to_1000_ms/at_least_1000_ms）；wire 仅累计交给 HTTP 传输的块，interrupted 仅为部分值，不含 framing/TLS；压缩耗时仅累计 worker 内工作。HTTP 两种编码在 2xx 响应时均等待上传 EOF 或 exchange 退出（含取消、超时、断流）再结束诊断，非 2xx 与发送抛错立即结束；只有消费上传 EOF 才记 sent，否则记 interrupted。每次上传仅记录一条，415 明文重发的两次上传各自记录。

网关错误保持协议 envelope、稳定 code、脱敏信息与 request ID；区分权限、quota、capacity、unknown/ambiguous binding、上游状态丢失、授权需要更新、client_too_slow、execution_indeterminate。提供者错误按 P27 脱敏透传其可操作成员。HTTP 提交前可回 4xx/429/502/503/504；Responses SSE 提交后提供者失败以 response.failed 事件、网关失败以 error 事件结束。原生 Images SSE 提交后的失败以 Images error 事件结束。WS 握手后不可返回 HTTP 状态响应；error 帧携带 status，lane 错误服从执行生命周期规范的 FIFO。认证升级后的首条create解析失败时，先尽力发送标准error帧再关闭连接，不回显未验证lane，不建立上游或创建执行；发送失败仍关闭，不自动重放。失败不伪装成功、EOF 不视为终态。

提供者错误中的单个有效 Retry-After 可回传给客户端，支持十位以内非负秒数或标准 IMF-fixdate。HTTP 失败响应回传头，Responses 已提交的失败流回传 error.headers，WS 错误使用内层 error.headers 或外层 headers。其余嵌套头不回传，大小写重复及畸形值忽略。客户端重试提示不改变内部冷却、重选或重放规则。

已认证且已解析的 Responses 请求在模型或推理档位校验返回 403 时，`Protocol request rejected` 增加 `requested_model` 和 `requested_reasoning_effort`。模型保留安全的已配置 ID，或符合常见 OpenAI 系列格式的短 ID，其他值记为 `unrecognized`。档位只保留已知枚举，缺失记为 `missing`，无效记为 `invalid`。收到旧顶层 `reasoning_effort` 时同样按枚举检查并单独记为 `legacy_reasoning_effort`。私有日志沿用请求 UUID 和进程级 16 条/60 秒限额。管理面拒绝诊断按 [U10](usage.md#u10订阅额度观测与按-key-统计) 保存档位及可信目录确认的模型。客户端错误和执行账本不承载这些拒绝诊断字段。

## P11：Desktop 与现有接入兼容

首版必须以明确版本的 Codex Desktop 为主要真实客户端，CLI 为补充；允许清单必须覆盖实际使用的模型选择/目录、HTTP JSON/SSE、WS、连接预热、压缩、工具结果提交和续接。仅 CLI 成功不得表示 Desktop 通过；warmup/compact 不得在首版替代验收中整体标为可选而跳过。具体模型、参数与客户端版本由验收矩阵声明，未验证组合明确拒绝。

必须验证标准 `/v1` 入口与现有 `/backend-api/codex` 前缀下的 responses（HTTP/WS）、models、responses/compact、images/generations 和 images/edits 等价路径，记录斜杠、认证、错误及模型元数据行为；不要求复制无关旧 API。HTTP 下游直连 HTTP 上游、HTTP 下游桥接 WS 上游及原生 WS 路径均须有外部行为验证。实现可复用或替换旧桥接设计，但不得因连接复用改变身份、重试与结算约束，也不得通过客户端全量改成另一传输来跳过验收。能力协商头只能表示能力，不得替代本地 Key 授权。

## P12：有边界的图片生成与编辑

Images generation/edits 是独立原生产品入口，直接请求所选身份的 /backend-api/codex/images/*，不经 Responses 图片工具改写。必须明确透传、图片模型授权、错误 envelope、用量与终态含义，不能依赖对话模型名称推导图片权限。Responses 托管图片工具保持独立能力与计量契约。

edits 必须支持已验证 Desktop 参考图编辑契约所需的图片输入（含适用的 multipart）、返回格式及流式行为；图片数量、类型、解码尺寸、multipart/掩码与输出均有界；提供者参数组合交由原生端点判定。直接提交的图片数据无需先开通公共文件上传/读取；不得默认抓取任意远端 URL。编辑与生成复用图片能力判定和执行治理，视觉输入仍单独判定。含图历史及图片工具可与 compact、流式压缩组合，权限不放宽。Responses 图片工具要求图片模型在 Key 有效 imageModels 中、对话模型已授权且配置 imageGeneration: true；Images 直接使用公开图片模型调用原生端点，hostModel 仅为无效兼容字段。客户端对已完成编辑主动发出下一次编辑属于新执行；网关不得将断线恢复自动变为重新编辑。

## P13：受控单身份 HTTP 配置契约

单身份 Key 先验证，再由应用层按模型与每个硬引用的主体/命名空间/身份判定准入。模型目录仅列可信配置允许的模型。`/v1` 与 `/backend-api/codex` 的显式 HTTP 路由共用同一授权和执行用例，不做任意后缀匹配；尾斜杠未定义时明确拒绝。HTTP 请求以 `application/json` 输入，不接受压缩请求体；字段、工具与对象类型按 P27 透传。

等待读取数据 HTTP 正文帧超时，沿用准入前 408。私有日志在现有进程级 16 条/60 秒限额内记录请求 ID、超时原因、是否已开始接收正文、`received_size_bucket` 和 `declared_size_bucket`。两种大小使用相同的固定区间（≤16、16–24、24–32、>32 MiB），未声明正文长度时声明区间为 `unknown`。普通读取和加密暂存均使用读取前获得的声明长度，不记录精确字节、原始头值或正文。

数据 Nginx 模板对超过 65 MiB 的正文在准入前返回固定 413 JSON（invalid_request_error/request_too_large），包含缩小上下文或图片的提示、x-should-retry: false 与 Cache-Control: no-store；不拦截或改写网关错误。网关 request_too_large 同样提供缩小请求提示。请求体为 64 MiB（与下游传输聚合一致）、JSON 深度 64、硬引用 32；input 条目与工具声明数量只受总字节约束。普通 Responses 上游 JSON 与累计流 32 MiB，单 SSE 事件/WS 帧 8 MiB。普通数据连接由私有 `dataConnections` 配置（默认128，8—1024），额外固定16条连接为控制接口留余量；入站异步通道高/低水位为 4/1，单次接收分配最大 64 KiB；数据 HTTP 正文空闲期限由私有 `requestBodyIdleTimeoutSeconds` 设置（默认 20 秒，1—120 秒），上传总期限由 `requestBodyTotalTimeoutSeconds` 设置（默认 120 秒，1—600 秒），显式空闲期限不得超过上传总期限，省略时取 20 秒与上传总期限的较小值；上游建连由 `upstreamConnectTimeoutSeconds` 设置（默认 10 秒，1—60 秒）；单次执行总期限默认600秒（可信配置1—1800秒），首响应默认30秒（1—120秒）、有效进度空闲默认60秒（1—300秒），显式阶段期限不能超过总期限，省略时取总期限的较小值。阶段计时由独立owner覆盖HTTP/WS/compact，SSE 注释、Responses SSE 空白心跳、ping/pong、重复 created/in_progress 和空 delta 不续期；JSON正文按非空负载字节推进，仍受总期限和大小约束。底层HTTP读取使用较长保护期限，不抢先替代阶段错误；发送至消费/绑定/输出始终在单调总期限内，下游写入 5 秒超时关闭连接。后续图片使用独立验证过的负载边界，不沿用文本限制冒充图片能力。

归属持久屏障在每个含对象的上游事件写下游之前完成；先确认终态属于当前执行，再观察可信用量，随后做对象绑定/输出。HTTP SSE的生命周期事件 response.id 及任何 response_id 必须与本执行首次出现的 response ID 一致，不从外来终态获取计量证据；稀疏HTTP流不额外要求先created。提供者输出前明确拒绝的零用量证据仅按[U13](usage.md#u13输出前明确拒绝的零用量证据)结算；除此之外，上游 EOF、无终态或缺失用量不得伪造成成功/零消耗。部分证据的计数只表示已观察下界，完整度为 partial，继续保留未知暴露。发生核心持久故障后停止后续发送，数据/管理 readiness 反映不可用，liveness 不作为账号额度判断。

配置与文件安全说明见 [单身份配置](../../development/single-identity.md)。Desktop、WS、预热、压缩的最终兼容验收仍按 P11，不能从 HTTP 合成结果推导。

## P14：单身份 WS 连接与 lane

配置 websocket 上游后，原生 WS 与 HTTP→WS 桥接复用相同持久准入/屏障/用量用例。握手只本地授权/容量管理，首个有效 create 才建立固定身份 socket；同 lane 串行 FIFO、跨 lane 可并行，不重连重放。固定身份上游 socket 因提供者关闭、网络断开或连接寿命到期而结束时，停止接受新 create；空闲时以 1000 正常关闭下游，有在途 turn 时先按已有证据结束执行并交接最终化责任（通常为 unknown），再以 1000 关闭下游。排队或在关闭后到达的 create 在 dispatch 前停止，不新增执行记录、额度占用或上游写入；连接 owner 释放 lane、请求体预留及 socket，不自动重建上游，客户端在新连接续接。stream_id 为 1—256 字节 ASCII 字母/数字/下划线/点/连字符，最多 32 个命名 lane（另含默认 lane），最多 16 个在途 turn；超限终止连接，已 dispatch 执行按原证据最终化。generate:false 使用独立 warmup 模式，仍占准入与未知暴露，不假设免费；预热响应生命周期事件须无生成内容；原生 WS 的有限耗时帧例外见 P15。response.interrupt 与未知控制按 P14a 转发；真实客户端仍按 P11/E10 验收，不从合成 WS 功能推导完整客户端支持。

下游 WS 消息/分片聚合为 64 MiB，单上游事件 8 MiB、累计执行 32 MiB；上游 peer 入站队列为 64 条/8 MiB，下游入站及原生请求调度队列各为 64 条/72 MiB，对齐共享正文池与小请求余量之和，单条仍受 64 MiB 入站上限约束，每 lane 最多排队 4 条，另持有一个有界 producer 消息；至多 33 个 lane worker，各自最多处理一个有界命令，5 秒拥塞终止连接；单 reader、串行 writer，校验 mask 角色/RSV/UTF-8，控制帧由帧读取层校验并本地处理 ping/pong。首 create 10 秒、后续请求仅在无执行/排队turn时计120秒空闲、连接寿命最多1小时；执行使用 P13 总期限，慢下游写 5 秒关闭。关闭 owner 覆盖未完成握手及已连接 socket，取消并等待子任务，不等待结算形成循环。

HTTP 桥接每执行新建上游 socket，不保证跨请求 store=false 连接缓存；原生 WS 续接使用原 socket。上游 reader 只校验生命周期归属：turn 的第一个生命周期事件确定 response ID，此后生命周期事件与 response_id 必须一致，否则关闭连接；连接内最近 1024 个已开始的 response ID 不能开始新 turn。带 response_id 或 response.id 且属于最近1024个已结束响应的终态后事件，直接下发到原 lane，不进入新 attempt 的证据、用量或终态判定；重复 response.created 不重新开始 turn。不属于任何已知响应的普通 turn 外事件（如额度通知）及没有响应标识的旧输出仍丢弃。提供者 error 事件结束当前 turn，以带 status 的 error 帧下发，连接保持可用；终态通过已准入 attempt 注册的同步证据 sink 观察用量，其他 lane 失败不得清除已接收的可信用量。终态与 EOF 同到时，消费已进入有界队列的事件后再报告 EOF；已观察用量不因网络关闭丢弃。连接关闭不证明上游未执行，未观察终态保持 unknown。

下游 WebSocket 扩展提议可以存在，网关忽略提议且不返回扩展协商头；没有实现压缩，不接受未协商 RSV 帧。不能因客户端提供可选压缩提议而拒绝整个握手并将 HTTP fallback 误算为原生 WS 成功。未支持的子协议仍拒绝。实际客户端检查须分别证明直连、桥接与原生连接行为，而非仅最终回答成功。

### P14a：原生 WS 客户端控制与前向兼容

`response.create` 保持完整解析、授权、持久准入及 lane FIFO。`response.interrupt` 的首次请求只在 response_id 属于本连接已收到 `response.created`、仍在途的响应时原字节转发至固定身份上游，不新增执行、不占准入、不改变 lane FIFO；可按 response_id 定位省略 stream_id 的控制。同一在途 turn 的重复中断不再写入上游。ID 未知、已结束或显式 lane 不匹配时，在请求 lane 本地回复带 response_id 的 `response.interrupt.failed`，不写上游且保持连接。上游 accepted/failed 确认按已知响应归属下发，确认先于或晚于终态均不影响账本，账本只按原终态证据结算。

原生 WS 下游关闭时，已 dispatch 且尚未终态的 turn 由原连接 owner 继续读取至终态或断开后最多10秒，且不超过原执行期限。若该 turn 尚未转发客户端中断，网关补发一次 `response.interrupt`，仅带该 turn 的 `response_id` 及非默认 lane 所需的 `stream_id`；不携带客户端其他字段，不新增准入或计费。中断资格在写入前按当前 turn 原子领取，客户端中断与断线补发竞争时只发送一次；已转发客户端中断的 turn 不重复补发。请求已 dispatch 但响应身份尚未到达时，在同一期限内等待其生命周期 ID 后再定向补发，不发送无目标中断；未 dispatch、已终态或上游已关闭时不补发。续读期间停止请求接收和排队请求的 dispatch，不再向下游写入内容；连接槽、lane、请求体预留保持至续读结束后释放；无 turn 或无需续读的连接关闭后立即回收，不等待10秒期限。Runtime 停止时取消并等待续读子任务。可信终态与用量按原规则结算，续读中观察到的结果仍记 `cancelled`/`client_cancelled`；超时、上游断开、返回 error 或未知事件后没有可信终态时保持 unknown，不重连、不重放。同连接其他 lane 的失败或取消不提前终止该 turn 的续读。HTTP/SSE（包括 HTTP→WS 桥接）与原生 Images 下游断开行为不变。确认 accepted/failed 本身不构成结算证据。

未知类型的对象消息在绑定上游后原字节转发；绑定前、或顶层含 input/model/tools 成员（含 null）时本地400拒绝。每连接独立令牌桶每秒恢复10条、突发20条，超速本地400且连接保持；控制沿用单消息64 MiB、共享正文预算、单reader/串行writer及5秒写期限。计数和最近响应归属随连接释放。未知控制每次放行/拒绝记录 codexone.protocol 结构化warning，仅含有界机器类型名、客户端version/UA类别与结果，不记录消息成员或内容。

未准入的 response.created 或没有等待准入turn的其他生命周期起点出现时，立即停止该连接后续dispatch；在既有首轮持久归属下记一条独立unknown执行（当前Key与固定账号、保留责任估算、模型未知），然后关闭连接，不重放、不重连。此已发生责任写入不再按新请求权限/额度准入，但保留存储容量上限；关键存储失败仍关闭并记录固定分类warning，不声称已持久成功。HTTP 与 HTTP→WS 桥接支持由客户端断开连接取消，不支持客户端控制消息。管理员强行停用可取消所选账号的在途请求；尚可写出错误时使用 `account_force_stopped`（HTTP 未提交响应头时为 503），上游结果仍按已有证据和未知责任规则处理。

## P15：客户端上下文与前台模式

完整 inline 消息、function/custom tool 结果、additional_tools 包及携完整 encrypted_content 的 reasoning/compaction 中的 id 为客户端本地关联标签，发送上游前移除。只有能让提供者读取存储状态的引用是硬引用：previous_response_id、item_reference、仅凭 ID 指向的 image_generation_call（无 result）与 reasoning（无 encrypted_content）；它们必须已绑定到当前主体/身份，否则 dispatch 前拒绝。call_id、加密上下文指纹和其他条目 ID 是路由提示（最近 64 个）：账号池中已知时优先选择其账号，未知或属于他人时忽略，不拒绝也不建立读取权。加密内容只能由签发它的上游账号解密，跨账号时由提供者拒绝。

WS generate:false 为独立 warmup 模式，普通 HTTP 不接受 generate 控制；预热生命周期事件只允许无生成内容的响应，`response.output` 可省略、为 null 或为空数组，沿用原封套形状。空输出不能替代可信用量；缺失用量仍为未知。Rust 原生 WS 在预热期间按既有路由、归属、顺序和资源规则透传 `responsesapi.websocket_timing`，保留未知遥测成员及嵌套结构。已支持的事件默认保留这些数据，转发与采信分别判断。隔离顶层响应、用量、错误、生成输出、业务控制，以及客户端可直接读取的 headers 和 safety_buffering。嵌套遥测里的同名字段按该遥测封套处理。符合既有路由规则的 `stream_id`、`response_id` 可用于交付，但 timing 不建立首次响应、有效进展、对象归属、用量或终态。它仍关闭未处理的 1009 例外。已结束的预热遇到带上述顶层业务成员的归属后续 timing 帧时隔离该帧。Rust 在现有私有 `invalid_upstream_warmup` 拒绝日志中使用固定原因区分非空/畸形输出、已知生成事件、响应元数据、WebSocket 耗时事件和其他非生命周期事件。原因不带上游字段值。

独立 HTTP POST /responses/compact 为 compact 模式，两个前缀共用授权/限额/屏障；即使生成走 WS，compact 仍走同可信 origin 的 HTTP 显式端点。返回 response.compaction 的完整 output 窗口不裁剪、不改写，不把 compaction ID 当 previous_response_id；窗口内对象先作为本执行的路由证据幂等绑定，再整体返回。压缩请求沿 64 MiB 请求、32 MiB 响应、总期限及失败语义；未支持模式/输入不发送。

reasoning、text、stream_options、include、tool_choice、metadata/client_metadata 等控制与可选字段原样转发；只有 reasoning.effort/summary/context、text.verbosity/format、tool_choice、parallel_tool_calls 的 null 在转发前移除。未知成员的显式 null 保留。tools 缺省与显式空数组保持区别，不合成工具声明，也不静默删除工具声明。

Responses Lite允许在input原位置使用additional_tools包，包与其中工具原样转发，仅移除本地包 id；image_generation 不得出现在包或 namespace 内，只能作为受权限映射的唯一顶层声明。HTTP按Lite包或明确标记生成有限Lite header，WS生成每轮有限metadata标记；客户端标识头遵守P28规则。原生WS每lane仅记最近成功响应的Lite标记、模型/响应ID；省略所有声明且同模型previous_response_id精确指向该响应才继承Lite模式，不跨lane/连接/失败恢复。

网关拒绝仍记录固定 code/reason 与服务端UUID，沿用16条/单调60秒全局诊断上限；提供者错误只额外记录短机器码 provider_code，不记录消息、字段值、工具名或请求正文。公开错误不包含内部 reason。历史日志未记录的信息不得事后推测为已确认根因。

## P16：受控模型目录

两个路径的 GET /models 返回有效白名单的 OpenAI data；只有所有模型均由显式内联或经验证私有快照提供完整 profile（非空 baseInstructions 或有效 upstream）时才同时提供同一集合的 Codex models，不裁剪成一个假装完整的子目录。所选客户端的 client_version 查询参数请求 Codex 目录；缺少完整 profile 返回 503 model_catalog_unavailable，普通模型列表仍可用。该查询参数只选择视图，不授予权限；503 不能阻止客户端自行 fallback，未采用目录不得算验收通过。

受信私有快照条目可提供 `upstream` JSON 对象，与 `catalog` 互斥。模型发现、离线导入与快照读取优先检查 `model_messages.instructions_template`，仅在缺失或为 null 时使用 `base_instructions`。有效指令须为非空、非全空白字符串。非 null 的 model_messages 须为对象，非 null 的旧字段须为字符串。若存在 slug 必须等于配置模型 ID。单条序列化上限 256 KiB，快照文件上限 4 MiB。原始资料和未知嵌套成员保留，两种指令不互相复制。

为兼容旧版本，加载私有快照和持久目录（含停用项）时，旧指令有效但新模板无效的资料仍允许启动。该资料视为不完整。若在可见范围内，普通模型列表仍可用，显式请求 Codex 目录返回 503。离线导入、新候选启用和资料更新均拒绝此类混合输入。

目录输出按配置覆盖 slug 和 priority，按模型与 Key 的有效权限调整档位和视觉输入。缺失输入类型时显式列出 text，双方都允许视觉输入时才包含 image。已有数组只输出 CLI 识别的 text、image、audio，按类别归一 MIME 名称并去重。发现环节仍仅凭明确的 image 声明识别视觉许可，MIME 别名不扩大授权。非 WebSocket 传输设置 prefer_websockets=false。快照来源沿用 codexone_profile。

完整目录的每个 Codex 条目以最终可见字段（排除 model_etag 自身）的 SHA-256 生成本地 `model_etag`。若加入单行标识后目录超过 1 MiB，则省略全部单行标识，保留模型及完整指令。两个 GET 入口以完整响应字节的 SHA-256 生成带引号的 `ETag`，保留 no-store 和完整响应语义。成功的普通生成 SSE（含 HTTP→WS 桥接）和原生 WS 握手以 `x-models-etag` 提示相同版本。已建立的 WS 不主动广播目录变化。目录不完整时无标识或提示。不采用上游同名版本，移除 `codex.response.metadata` 的 headers 中的 `x-models-etag` 与 `x-model-etag`，保留轮次状态和其他成员。数据面按目录修订、Key 标识与修订、过期快照数量缓存最多 32 条提示，先进先出，随数据面释放。刷新提示不参与授权和计费。

Codex CLI 0.178.0 对符合自动发现条件的自定义 HTTPS provider 的目录响应施加 1 MiB（1,048,576 字节）上限。显式 `model_catalog_url` 路径不应用该上限。管理台测量完整的目录 JSON 响应，包括 OpenAI 列表、Codex 条目和预算字段，达到上限的 90% 时预警。超过上限或缺少完整 profile 时单列结果。字节诊断不修改目录；数据面继续按上述完整性与授权规则响应。详见 [CLI 0.178.0](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/model-provider/src/models_endpoint.rs#L271-L295)。

旧 `catalog` 为兼容合成路径，行为保持；部署内联 catalog 对快照条目作整体覆盖，覆盖后沿用合成路径。模型基础指导会替换客户端默认指导，管理员须针对模型/版本审核；网关不复制或发明客户端默认提示。目录不授予额外权限，不证明提供者已支持声明的能力。

配置顺序决定 priority，目录内容（包括 upstream 及快照哈希）、指导与顺序进入策略版本；计价版本只包含模型 ID/费率，指导不进入核心持久库。实际版本须显式发现并采用目录和已配置指导，不得以 fallback 元数据下的生成成功充当目录验收。

受管 Key 配置模型档位限制后，Codex 条目仅提供 Key 获准且 profile 支持的档位。原默认档位不可用时，目录默认显示第一个允许值。该显示值供客户端选择，请求仍须显式发送档位。有效档位为空的模型从两种目录移除。越权、缺失或无效档位在执行前返回 403 `reasoning_effort_not_allowed`。

模型目录和 Key 策略使用 `persistent`。受限请求的顶层和更新项按 Codex 的 `disabled` 值匹配该策略，直接发送 `persistent` 不通过校验。续接历史及准入事务使用策略名，原始报文保持不变。客户端自行解析 Ultra，网关按实际线上的档位校验，不从 `ultra` 推导额外授权。

Rust 网关按序读取 `configuration_update`。当前模型和账号目录校验顶层基准与最后仍生效的更新，早期已被覆盖的档位可随历史重放。Key 限制仍核对顶层值及全部已知更新，包括已证明的引用历史。预热可省略顶层档位。档位更新仅接受可解释的 `type` 与 `reasoning.effort` 结构。不明上下文、无效更新、模型或 Key 档位拒绝在准入前返回 403 `reasoning_effort_not_allowed`，并提供相应固定子原因。通过授权的报文保留档位字段和条目顺序。

原生 WS 只对同一活动上游连接、同一 lane 的最近成功且已绑定响应保存有界档位事实，并要求模型与 `previous_response_id` 匹配。发送新一轮时旧事实失效，可信完成后才建立下一轮事实。失败、压缩输出和上游替换均不能提供新的连续档位事实。HTTP 独立请求按完整输入校验；需要未证实的 HTTP 引用续接、跨 WS 连接、重启后旧引用或不透明压缩上下文时，有限制的请求默认拒绝。无限制的请求沿用既有透明转发。

## P17：Responses 流式压缩 v2

普通 /responses 的输入可含单个末尾 `{"type":"compaction_trigger"}`；该控制无 ID/状态/附加 payload，不与 generate:false 或独立 /responses/compact 混用。它使用 compact 执行模式与相同授权/准入/用量/归属屏障，传输仍走普通 HTTP JSON/SSE、桥接或原生 WS，不改路由为独立压缩端点。

对应输出允许 compaction 项无对象 ID，以非空 encrypted_content 的类型指纹先持久绑定，再暴露完整内容。仅 output_item.added 阶段允许缺失/空的未完成内容；done 必须完整。流式成功必须恰好一个 compaction done，与终态窗口中唯一 compaction 的内容/已提供 ID 一致，output_index 关联有界且必须对应终态 output 数组中该项的实际位置；JSON 成功窗口同样只接受一个完整项。不得在压缩中创建新的客户端工具调用；未支持对象及不一致窗口明确失败，已经观察到的可信用量继续结算。终态缺失保持 unknown，不把 added 或 done 当作执行完成。

普通 Responses 的压缩响应 ID 属于该执行的 response，可按归属用作 previous_response_id；它与独立 compact 返回的 compaction 操作 ID 不同。客户端自行重建后续窗口，完整加密上下文按 P15/I11 验证；网关不自动补正文或重放执行。[CLI 0.163.0 实现依据](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/compact_remote_v2.rs)

## P24：订阅池 HTTP 装配

订阅池复用既有 JSON/SSE/compact 的客户端校验、提供者观察、绑定屏障和累计用量契约；当前托管 Key 与模型白名单先于路由。Core 原子选择后仅向选中身份的固定目标发送 POST（压缩请求的输出前 415 允许 P10 的一次同账号明文协商重发），认证头由可信 work 装配，下游 Authorization/account/组织/项目头不透传。HTTP client 禁止重定向、代理继承和解压；仅请求发送前允许在原总期限内有界重试建立连接，使用 HTTP/1 及单次连接；不能安全重放的失败返回并收尾。

池的原生 WS 只在明确配置 websocket 上游时升级；身份固定见 P26。临时账号不可用/需要刷新、刷新授权失败/冲突/容量/存储失败使用脱敏的类型化错误码，不回传上游错误正文。就绪状态读取当前账号并结合存储及运行 owner，不把空池配置当可用账号。

## P25：池 HTTP→WS 桥接

私有配置可明确选择 HTTP 或 websocket 上游，缺省为 HTTP；不接受任意 URL、header 或其他传输值。传输进入有效策略摘要，不改变相同模型价格的摘要。HTTP→WS 在唯一持久准入后用所选 work 的固定目标与认证头建立一次上游连接，再执行一个 turn，向下游返回 JSON/SSE；握手或传输失败只收尾该 attempt，不另连/换账号重放。独立 compact 继续使用所选身份的 HTTP compact 路径。

网络观察/绑定/用量逻辑与原生单身份 WS 共用。已知关闭或无效的既有 peer 须在新 turn 准入前拒绝，不能为了重构在坏连接上新增 intent；桥接新 peer 在其已持久上下文中准备。桥接的配置总期限包含连接、TLS、升级和 turn，超时关闭并等待其 socket，不仅约束握手后的正文。


## P26：池原生 WS 连接归属

升级仅验证当前 Key 和连接容量；首个有效 create 才在 Core 原子选择账号并持久准入，之后用该 work 建立一次上游 socket。连接固定 principal 下的 namespace/identity，默认及所有命名 lane 逐 turn 重验当前 Key、账号/凭证和归属交集，不能因无 previous ID、刷新或新 lane 另选账号。draining 允许已固定连接续接，disabled 阻止新 turn；认证或上游失败只结束原 attempt/连接，不重连重放。

首个执行 owner 与连接 owner 是同一结构化任务组的兄弟，通过容量一交接传递首 context/认证及首 turn 结果。首 turn 结束立即交回自己的最终化 ticket，上游 socket 仍由连接 owner 监督；后续 turn 独立准入和最终化。首执行的配置总期限包含连接与升级；首准入失败、超时、下游断开或 Runtime 关闭必须结束交接双方并等待网络任务；下游断开的已中断 turn 按 P14a 有界续读后结束。保持 P13/P14 的 lane、排队、帧和连接寿命边界，共用协议/用量观察，不新增恢复或自动重试语义。

图片原生入口的配置、透传、并发与期限见[图片配置](../../guide/images.md)。所有入口将能力要求随 admission 持久保存并在原子准入复核；Images 不再选择宿主或改写为 Responses。原生非流式 200 仅在有效 data[].b64_json 非空时判成功；SSE 仅可信图片 completed 事件及有效图片授予完成证据。Responses 托管图片工具仍以可信 response.completed 判定，output_item.done 与预览不承诺整个操作成功。

数据服务持有 64 MiB 共享正文容量和额外合计 8 MiB 小请求余量，普通正文全部计量；总大小不超过 8 MiB 的普通正文优先使用余量，再使用共享。控制正文仅使用共享。HTTP 已知长度在读取前一次申请，chunked 随读取增量申请；WS 单帧按声明长度、分片随聚合增量申请。启用[加密暂存](operations.md)的合格大 HTTP Responses 在接收期先申请独立磁盘额度，完整接收后才申请共享内存以校验正文，HTTP 发送正文完成加密暂存后即归还解析额度。部分正文增长的转池在同一预算锁内完成，失败保留原预留至 owner 清理，不持有部分内存容量等待。

HTTP 已知长度和 WS 首帧的空 lease 可进入全局最多 4 个等待者，最长 5 秒，计入原请求读取/首 create 期限。已认证的普通 HTTP 已知正文超过 8 MiB 时，每个 Key 最多持有一张等候票据。获得容量后即移除票据，容量充足时仍允许同一 Key 并行上传。共享申请按空 lease FIFO；小请求余量按小请求等待顺序，不被大请求阻塞。等待时不占正文容量；取消/断连移除票据。WS 暂停主动 read，已在途数据额外暂存最多 256 KiB，超限提前拒绝；事件循环延迟不能使超时请求获批。队满、同一 Key 重复申请大 HTTP 等候票据、超时或增量不足返回 HTTP 503 capacity_exhausted、Retry-After: 1，WS 的容量拒绝返回带 status: 503 的 error 帧并丢弃该消息；单条超过 64 MiB 为 413。解析后可清除原 Data，正文 lease 由请求/turn owner 在完成或丢弃时幂等释放，直走 HTTP 上游的大 Responses 正文可按[运行规范](operations.md)提前释放。72 MiB 是正文预留上界，JSON 树、序列化、base64、网络队列和输出仍占额外内存。Images multipart 转原生 JSON，原生 Images 响应上限 48 MiB，Responses 图片工具上游限制不变。

可信离线profile导入及字段边界见[模型快照](../model-profiles.md)。目录的codexone_profile仅披露来源标签/版本/字节摘要/采集时间/客户端清单/覆盖与30天陈旧标记，不含本机路径；codexone_execution_budget披露有效三阶段秒数及默认/配置来源。均不授予权限或承诺客户端/提供者兼容，缺模型拒绝新启动，不静默替换。

## 可信上游出网代理

CODEXONE_UPSTREAM_HTTP_PROXY为可信进程配置，未设置或空值直连；非空仅接受http://proxy.example.invalid:7890及可选根斜线，不接受userinfo、非根路径、query或fragment。无效值在启动/check-config拒绝且不回显；不自动采纳HTTP_PROXY/HTTPS_PROXY/NO_PROXY或下游headers。生成HTTP、原生WS、认证/刷新及额度GET统一使用该代理，管理/健康监听不改变。代理失效不得回退直连、重定向或重放已派发请求；提供者authority和TLS主机名/证书校验保持。

上游 WS 直连和代理主机名的地址选择在同一次连接尝试的期限内完成。Rust 使用 Tokio 的 TCP 连接，按解析结果尝试地址。取消、超时及服务停止回收在途连接；地址选择不改变 CONNECT、TLS、提供者握手及请求不重放规则。

原生WS先完成有界HTTP CONNECT，再在隧道内对原目标握手TLS/WS，CONNECT不含订阅Bearer或下游凭证；代理握手复用连接owner/期限/取消关闭路径。代理拒绝与提供者拒绝分别分类；有可信HTTP状态时仅记录100—599整数、固定错误码/reason及服务端UUID，受既有16条/60秒限额。上游 WS 在等待终态时收到 close 帧，保持既有 execution_indeterminate/502，附固定 reason `upstream_websocket_close`，仅记录 1000—4999 的数字 `upstream_ws_close_code`；无 close 帧的正常 EOF 为 `upstream_websocket_eof`。不记录关闭文本，不把下游关闭归为上游关闭，不改变终态队列、账本或 envelope；终态已完成的正常关闭不新增拒绝日志。不记录代理地址、提供者错误正文、任意字段或标识，不在公开envelope增加内部字段。已知不支持max_output_tokens仅记固定分类，不静默删掉请求约束。没有用量证据的失败继续保留unknown责任，提供者明确拒绝的例外见 U13；代理拒绝不属于该例外。

Responses HTTP流的200响应允许媒体类型缺失/空值，仍须通过原有有界SSE解码、事件/模型/对象归属、终态与可信用量验证；不将无头HTML/JSON/空流当成功。非空媒体essence须精确为text/event-stream，参数/大小写允许，相似前缀与JSON/HTML拒绝。每进程最多一次缺头观察仅记固定事件/UUID/200，与16条拒绝预算独立；拒绝媒体仅记固定JSON/HTML/other，不记录原值或正文。

Responses HTTP 上游 SSE 先拼接完整事件的各行 `data:`。拼接结果为空或仅含 ASCII 空白时，无事件名、空事件名、`message`、`ping`、`keepalive` 按传输心跳忽略，不向下游发送，也不形成进度、终态或用量证据。其他显式事件名带空白数据视为无效事件。含非空白数据的事件继续按原规则验证 JSON 或精确的 `[DONE]`。

JSON响应的头/正文/end作为同一有界writer sequence提交，沿用5秒写期限/背压，不能在正文与end之间独立异步让出而留下合法快速关闭的窗口。Responses完整成功终态通过校验/绑定并成功提交下游writer后，同步观察成功结果，再做期限任务组等收尾；迟到关闭不改写已观察结果。提交失败/部分输出/仅usage/item.done/隔离扩展均不观察成功，failed/incomplete既有失败观察保持优先；不忽略写错，不承诺对端已收到/消费或执行工具。可信用量及unknown责任仍独立持久。

Responses SSE 在执行用例已返回并移交最终化之后，才写入网关 `[DONE]` 和 HTTP end。这两个收尾写入失败只记录独立 info `Response stream finish failed after execution`，reason 仅为 `downstream_done_write` 或 `downstream_end_write`，附服务端 request UUID；无 code/status，独立限额 16 条/60 秒，不消耗真实拒绝的 warning 预算。此分类只作用于上述两个 I/O await；未开始/重复结束等状态错误及执行内错误保持既有拒绝日志。响应写入、错误映射、结算、用量、重试与取消均不改变；成功提交 writer 不保证客户端消费，也不保证网络结束标记送达。正常 JSON 与原生 WS 没有此 SSE 收尾分类。已成功提交 response.completed（或 completed JSON）的 HTTP writer，若后续执行收尾抛 CancellationError，诊断为 info `Response cleanup after completion` / `execution_cleanup_cancelled`；提交前取消、显式协议/上游错误和期限错误仍用原日志。已结束 HTTP 响应后，等待下一请求且尚未读到任何 request part 时，IOError/CancellationError 只诊断为同名 info / `downstream_idle_read`，引用上一响应的 UUID；首请求及新请求已有 part 的错误保留拒绝日志。两种 cleanup info 与 SSE finish 共用独立 16 条/60 秒预算。上述分类不改变既有错误写入尝试、客户端响应、执行失败分类和持久责任。

usage 只解释 input_tokens、output_tokens 与 input_tokens_details.cached_tokens 作为计量证据，值须为 0—1000000000 整数；畸形计数不形成证据（完整度 partial 或无证据，账本保持 unknown），不使执行失败。向客户端回传时保留未知 usage 成员及嵌套扩展，仅局部省略已知 input/output/total、cached/cache_write/reasoning、ttl_30m_tokens/ttl_12h_tokens 的畸形整数或已知明细的畸形容器，保留成员顺序。内部可信计量独立读取原始事件，不将未知明细当作额外消耗或执行事实。


## 请求契约选择

可信配置选择responses或codex-subscription请求契约，不能由下游覆盖；账号池与非loopback订阅固定后者。普通订阅HTTP使用stream=true/store=false；下游JSON仅提交已验证终态，SSE逐事件提交。显式 store=true 准入拒绝。普通 HTTP previous_response_id 准入拒绝（包括 HTTP→WS 新连接桥接），原生 WS 保留同连接续接。带图片工具的 Responses 沿用既有已验证归属续接。订阅普通路径非null max_output_tokens/temperature/top_p/truncation/prompt_cache_retention/metadata返回400 unsupported_backend_parameter，不静默删除限制；其null在组装时移除；service_tier 等其他字段透传。字符串input映射为等价user消息数组。带图片工具的订阅 Responses 遵循同一 stream、store、input 会话组包，保留已有参数透传及工具专属字段。原生 Images 和独立 compact 沿用各自契约。合成验证不替代真实客户端/模型验收。

上述订阅参数拒绝的私有日志 reason 为固定 `backend_parameter_<字段名>`，字段名仅限 max_output_tokens、temperature、top_p、truncation、prompt_cache_retention、metadata、store、previous_response_id。多项不支持时按上述六项顺序、store、previous_response_id 报首项；保留既有日志容量限制，不记录参数值或正文，不向公开错误 envelope 添加 reason。仅准入前诊断将 400 unsupported_backend_parameter 记录为 invalid_request；执行内错误、未知执行及派发规则不变，历史诊断不重分类。


普通订阅WS组包保留stream=true/store=false，与固定Codex客户端ResponseCreateWsRequest一致；通用responses WS仍按其隐式流规则移除stream。公开 API WS 与订阅后端分别组包，原生 Images 沿独立契约。

## P27：开放协议透传

客户端与提供者协议持续演进，网关不以封闭允许集合解释它们。复盘与取舍见 [开放协议透传](protocol.md)。

- 请求：Images JSON 原字节转发，仅缺 model 时补部署默认并重新序列化；multipart 仅在 /v1 edits 转换为原生 JSON。未知字段保留，尺寸/质量/背景/格式/fidelity/n 由提供者判定；网关检查模型/Key 授权、stream 类型、内联参考图与容量边界，对象须含字符串 image_url。Responses 除 P09/P13/P15/P16 列出的网关职责外，未知字段、条目、part 与工具声明原样转发。仍拒绝 background=true、conversation/prompt、HTTP generate、错位或带成员的 compaction_trigger、非布尔 store/stream、包内或 namespace 内 image_generation、未拥有的硬引用。任何位置的 input_image（含工具结果数组）要求视觉权限；Images 参考图/mask 只接受有界内联 PNG/JPEG/WebP，mask 参数关系交由提供者判定。
- 响应：只提取 response ID、条目 ID、call_id、reasoning/compaction 指纹、已知计数和终态；未知字段、条目类型、part、annotations、状态值、回显与输出项数不导致失败，未知事件原样转发给流式客户端但不授予归属/用量/终态。普通输出不再做多视图语义关联，流式压缩不再做窗口一致性校验。绑定对同一主体/身份幂等，每 attempt 最多 1024 个，超出后续对象不绑定。
- 提供者错误：保留 type/code/param/message/plan_type/resets_at/resets_in_seconds 及 P10 允许的 Retry-After。message 中 org-/user-/proj-/acct 标识和邮箱替换为 [redacted]，附网关 request_id。HTTP 非200 返回对应 4xx（401 映射 502 upstream_authentication_rejected，5xx 映射 502/503）；429/额度类错误为 429。内部账号冷却按账号健康规范处理 Retry-After、resets_in_seconds 和 resets_at，不因此改写客户端错误或重试提示。除下述 Responses 例外，无数字状态的 SSE error 根据已识别的永久拒绝 code/type 映射 400，显式状态优先；未知拒绝仍为 502。Responses SSE 已开始时以 response.failed 下发，原生 Images SSE 使用 error 事件。原生 WS 以带 status 的 error 帧下发且连接保持；response.failed 终态原样下发、error 脱敏，结果记为失败并保留可信用量。
- `x-codex-exclude` 和 `x-codex-exclude-stream-fields` 沿用有界请求头转发及逐跳过滤，不触发未知扩展提醒。
- 独立 Responses `error` 无数字状态时，`subscription_sharing_usage_limit_exceeded` 或 `type=usage_limit_reached` 且 `code=spend_limit_reached` 对外映射为 429。仅调整客户端状态，原有拒绝证据、账号冷却与结算条件不变。

- Responses HTTP SSE、原生 WS 和 HTTP→WS 桥接对已关联到当前执行的 `response.failed` 读取结构化的 `response.error`。有效的显式错误状态优先，HTTP 200 仅表示流已建立。额度和鉴权分类进入账本，缺少可信结构化证据时保持通用上游拒绝。仅在首个处理事件满足 U13 明确拒绝证明时使用额度重置提示或鉴权拒绝更新账号健康。输出后保留可信用量和固定失败分类，沿已建立的流交付脱敏终态，不触发账号冷却或重放。
- `response.incomplete` 的 `incomplete_details.reason=interrupted` 继续由原终态交付，用量详情可识别中断。账本保留旧版可读的 `unspecified` 原因并附独立中断标记，读取时仅将该组合展示为 `interrupted`。中断依照既有未完成规则核对用量和归属。
- 对无数字状态的独立 Responses `error`，精确的提供者 code `server_is_overloaded` 对外映射为 503，`api_key_spend_limit_exceeded`、`project_spend_limit_exceeded` 和 `organization_spend_limit_exceeded` 对外映射为 429。HTTP 响应提交前使用对应状态，原生 WS 在错误帧中携带该状态，已开始的 SSE 沿用 `response.failed` 封套。提供者 code 与合法 Retry-After 仍按 P10 透传。内部沿用 `upstream_unavailable`（过载）与 `upstream_rejected`（开支限额），开支限额 code 本身不构成未执行证明或账号冷却信号。保留既有零用量证明门槛，缺少可信证据的过载记为未知。
- 提供者错误的 `code` 精确为 `model_not_found` 时，只允许保留 `subreason: "model_not_in_accessible_catalog"`。状态码、重试提示和用量证据沿用既有分类。

订阅合约最终 HTTP POST /responses 的唯一明文编码严格大于 8 MiB 时默认 zstd（level 3、无校验/内容大小/字典、单线程、单帧）。可信启动配置 upstreamRequestCompression 接受 zstd/off，upstreamZstdMinimumBytes 为非负整数且严格大于才启用。压缩由网关设置唯一 Content-Encoding，删除长度和传输编码后由 HTTP 传输生成 chunked；明文保留 Content-Length。官方客户端使用整包 Content-Length，此 framing 差异仍待真实上游兼容验收；off 重启回退明文。真实 WS（含未压缩 12 MiB 请求边界）、独立 compact、Images、辅助端点和第三方 responses 合约无条件明文；合法 WS→HTTP 大请求回退可压缩。解压字节与同一份最终编码完全一致，未知字段及顺序不变；不扩展入站或响应解压。

原生 Images SSE 按完整事件有界暂存后检查，普通事件原字节下发（含注释、event 行、CRLF、`[DONE]`），`type: error` 原文不下发，按上述 P27 脱敏后结束；不缓冲整流，沿用单事件与总量上限。

非流式原生 Images 请求收到扁平 SSE 完成事件时，按到达顺序聚合为 JSON；每个完成事件的 `b64_json` 及提供的 `revised_prompt`、`generation_id`、`image_metadata` 放入同一个 `data[]` 项。

原生 Images 两前缀均 POST 至所选身份上游 /backend-api/codex/images/generations|edits；与 Responses HTTP 共用受限客户端标识头，额外转发 x-codex-image-turn-id，账号认证由服务注入。`x-openai-actor-authorization` 是 Codex 客户端的本地门控标记：Desktop 自定义 provider 配置它（且 `requires_openai_auth = false`）才会声明内置生图与独立搜索工具。网关接受携带它的请求、不据此授权，任何上游请求（Responses、Images、控制接口共用的标识头允许列表及 WS 握手）均不得携带。回传 x-codex-imagegen-request-id 和网关 x-request-id。服务持有独立 imageConcurrency 许可池（1—8、默认2），等待最多30秒；超时429 image_capacity_exhausted / Retry-After: 1，无 intent/派发。成功、失败、取消与断开均只归还一次许可；账本未知责任不随许可归还而释放。

Desktop 辅助控制接口采用[精确方法/路径允许列表](../control-endpoints.md)，仅启用的托管 Key 可访问；analytics-events/events 的 POST 本地 202 `{}`，其余单次账号授权后透传，不创建生成 intent 或扣减 Key 生成限额。请求原字节/查询串/Content-Type 保留，辅助正文最多 8 MiB 且全部计入共享 64 MiB 预算；响应提交前有界收集最多 16 MiB，超出 502。成功状态/正文与安全头回传，错误遵循 P27；账号池辅助 5xx 仅在服务内冷却同账号/端点；429 保留账号级配额保护，不推测更窄作用域；401 标记当前凭证健康。实际选择时重新读取冷却并保留适用 Retry-After。数据服务持有全局 8、每 Key 4 的无等待舱壁，超限 429 control_capacity_exhausted、Retry-After: 1，所有结束路径单次释放。派发总期限 60 秒（memories 为 300 秒），超时 504 表示结果未知，取消并等待本地上游、不重放。只记录有界路径类别/Key ID/账号 ID/状态/耗时，realtime 仅状态/耗时；头部软亲和、读取期限和安全响应头范围见[开发约定](../control-endpoints.md)。不扩展 realtime WebSocket、transcribe、files 或 usage 路由。

## P28：客户端标识与连接容量

网关会以 Codex 官方客户端的标识与官方 OAuth 客户端 ID 访问上游；这可能违反提供者条款、触发风控或导致账号受限，内部端点与协议可能随时变化。兼容设置不代表官方授权，使用者须自行确认条款与账号风险。

Responses HTTP、compact、Images、控制接口和上游 WS 握手共用客户端标识规则。入站 User-Agent 以 `codex_cli_rs`、`codex-tui`、`codex_exec`、`codex_sdk_ts`、`codex_vscode`、`Codex Desktop`、`Codex ` 或 `ccodex-internal/` 开头，或 originator 精确属于 `codex_cli_rs`、`codex_vscode`、`codex_sdk_ts`、`codex_exec`、`codex_chatgpt_desktop`、`Codex Desktop`、`ccodex-internal` 时为原生（值区分大小写，头名不区分）。`x-codex-*` 不是原生判定信号。原生标识保持原值；非原生移除入站 user-agent/originator/version，设置 `codex_cli_rs/<version> (<os>; <arch>) <terminal>`、`codex_cli_rs`、`<version>`。原生 WS 按该下游连接握手头，HTTP→WS 按该 HTTP 请求头；不从先前请求继承。所有这些路径统一转发 x-codex- 前缀头（头名不区分大小写、每个值最多8 KiB、按入站顺序最多32条，超限省略）；Connection声明的逐跳头仍去除，认证、账号与本地门控头不转发。`x-codex-beta-features`、`x-codex-window-id`、`x-codex-parent-thread-id` 为已知头，仍受相同转发边界约束，不记未知日志。`x-codex-installation-id` 和 `x-codex-routing-hint` 属于服务端控制字段，即使由客户端提供也不转发，并记录为 blocked 协议扩展。其余未知前缀头放行时记录结构化warning，只有头名、客户端version/UA类别和结果，无头值；未知version或类型名不满足有界机器标识格式时只记invalid。

续接标识按允许列表保留，包括 session-id/thread-id 与既有旧头；不根据 body 的 prompt_cache_key 合成或覆盖会话头。额外允许有界 OpenAI-Beta、x-openai-subagent、x-openai-memgen-request，仍剥离逐跳成员。订阅上游 WS 缺少 OpenAI-Beta 时补当前实现的 responses_websockets=2026-02-06 协商值；显式值不改写。HTTP JSON/SSE 回传首输出前观察的有界 x-codex-turn-state。订阅 WS 不把本轮状态固定在握手：HTTP→WS 将明确状态投影到 client_metadata，原生后续消息只用自身字段；直接 HTTP、HTTP→WS 和原生 WS 均记录 metadata 事件的每个有效状态来源，包含 SSE 已提交响应头后的事件和原生 WS 已归属的轮次外事件。只有执行内首个事件状态可用于 HTTP 返回头，原生 WS 不补发头。来源账号约束与失效拒绝见控制接口约定，不授予对象或排空权限。策略统一位于 Transport/ClientHeaders；会话软偏好及回退见[控制接口](../control-endpoints.md)。SDK 特征 `x-stainless-*`、`x-openai-client-*`、认证/账号/Cookie、门控头和 hop-by-hop 头不透传。账号认证仍由服务注入。非原生请求优先使用显式 `clientFingerprint.version`。省略时使用与模型发现相同的内置基线 0.180.0，若可信模型快照有更新的客户端版本则选取其中最高版本。可信离线 `clientFingerprint` 配置及版本选择见[单身份配置](../../development/single-identity.md)，请求路径不在线查询版本。

HTTP Responses、独立 HTTP compact、HTTP→WS 与原生 WS 保留 `client_metadata.originator`，不合成或复制该值到标识头。客户端自报标识仅用于转发兼容和诊断。developer 消息、工具声明、调用及结果的顺序和 `prompt_cache_key` 按 P15 转发规则保留。见 [Codex #68053](https://github.com/openai/codex/pull/68053) 和 [CCodex 兼容问题](https://github.com/Soju06/codex-lb/issues/2560)。

大请求、含图请求、工具声明较多以及 compact 请求可记录正文大小区间、视觉输入标记和工具数量区间。compact 执行失败按已有结算分类记录。原生 WS 会话结束记录有界原因和时长区间，上游 WS 事件超限单独分类。日志限频，不含请求正文、图片、工具名、会话 ID、缓存键或关闭原因原文。诊断不改变准入、输入历史、绑定或重试。

状态头在原始载体上验证，畸形、重复或声明为逐跳成员时明确拒绝；有效状态在既有头部容量内优先保留，不能因过滤变成无状态请求。HTTP SSE 与 WS 共用 metadata 状态提取规则，SSE 已提交头后仍观察来源。原生 WS 首轮状态校验失败遵守 P10 的标准错误帧契约并记录拒绝，握手状态无效则在升级前拒绝。

普通连接限制 `dataConnections` 默认128、允许8—1024；总接受容量为该值加固定16条控制余量。普通连接达到上限后保持既有容量拒绝：WS 握手明确返回 HTTP 503 `capacity_exceeded` envelope 后关闭，不等待握手超时；控制舱壁仍能返回429。显式 Key 活动限制、每账号 16 并发、握手期限及共享正文预算共同生效；全局记账参考值不阻断。HTTP 与 WS 上游建连期限共用 `upstreamConnectTimeoutSeconds`（默认 10 秒），HTTP 仅发送前的连接建立可在原请求总期限内退避重试；请求发送后不重放、不换账号。HTTP 保持 HTTP/1、`maximumUsesPerConnection = 1`，避免陈旧连接的发送后失败。单身份和账号池原生 WS 首个有效 create 均先持久准入，再建立上游；握手拒绝能由该执行 owner 最终化。

请求推理强度和服务档位的账本观察见 [U10](usage.md#u10订阅额度观测与按-key-统计)。服务档位沿用客户端透传和原有 null 省略规则。开启 [Key 的 Fast 设置](control-plane.md#按-key-请求-fast) 后，普通 Responses 生成的上游请求使用 `service_tier=priority`，覆盖客户端字段。HTTP/SSE、HTTP→WS 桥接和原生 WS 使用相同规则。静态身份、预热、压缩（含流式压缩）和图片生成沿用各自原有行为。

原生 WS 每轮读取当前认证的 Key 修订。网关用同一修订生成有序载荷并完成准入，WebSocket 大小检查以改写并编码后的载荷为准。修订在准备与准入之间变化时，现有准入校验拒绝该轮，载荷不会发送。已准入请求保留当时的请求档位。

## 协议扩展的解释边界

普通 Responses 的首响应、进展空闲或总期限触发时，网关可记录一条按请求去重、每进程每分钟最多 16 条的私有诊断。字段为请求 UUID、固定触发原因、最近一次刷新进展期限的已知事件名称与 Unix 毫秒，以及触发时进展期限剩余毫秒数。非流式 HTTP 响应正文块使用固定标签 `response_body_bytes`。已结束的进展监视阶段只保留最后有效事件，省略计时余量。负数表示进展期限已经过去。计时任务只捕获有界快照，由请求 owner 在取消及等待相关任务退出后写日志。该日志记录计时器触发，账本另行反映实际结算结果；不记录事件正文，不改变原有计时和结算规则。

保留传输内容、提取业务事实、判断执行风险互相独立。ProviderEventSemantics 仅映射已知 lifecycle、output_item、part/delta 及工具阶段；未知事件原样转发（须先满足 lane/response 隔离与资源边界），不能因携带 item/item_id/call_id 就授予归属、续期或终态。已知 output_item 封套仍可建立 item ID；function_call/custom_tool_call 才解释 call_id。未知事件、metadata 和空 delta 不推进 first/idle；原生 Images 只将已知 completed 与非空 partial_image 作为进展，未知图片事件不续期。total 期限继续独立生效；既有工具阶段事件的重复语义未在此承诺全面去重。

协议观测识别 `response.metadata`、`codex.response.metadata`、`responsesapi.websocket_timing`、`response.output_item.interrupted`、`response.interrupt.accepted` 和 `response.interrupt.failed` 的名称。诊断名称识别独立于执行进度、响应归属、结算和 1009 分类。

未知应用事件即使暂时不能关联到响应，也否定未处理的假设：reader 在入队/丢弃前关闭该 turn 的 1009 例外，无法归属到在途 lane 时保守作用于该连接已派发的在途 lane，但不将事件作为它们的归属、用量或完成证据。明确属于旧 response 的事件继续隔离，不污染新 turn。Rust 原生 WS 对已结束轮次丢弃已知生成输出事件，以及携带其他可绑定对象或不具备有效响应 ID 的迟到生命周期帧。仅重复已知响应 ID 的生命周期帧仍可透传，重复的 response.created 继续丢弃。中断确认、符合既有约束的遥测及不授予对象归属的扩展沿用原转发规则。rate_limits.updated、codex.rate_limits、response.metadata、codex.response.metadata 仅在不携带 response/response_id/item/item_id/delta/output 时可作为连接元数据例外。transport 关闭后保留当前 turn 的风险证据供 1009 分类；仅连接上唯一已派发在途 turn 可接受该未处理例外，多 lane 同时在途时连接级 1009 无法证明每轮均未处理，保持 unknown。其他关闭不据此重放。

Responses 所有入口统一回传修正：保留未知 usage 根成员及嵌套明细，仅局部省略已知的畸形整数/明细容器，维持错误脱敏。该回传文档不作为内部计量来源。图片结果采用有界、非空、规范 base64 封套校验，不使用参考图输入 codec、不本地执行或抓取产物；输入图片限制不变。所有原生 generation 的 JSON 输出均在提交前检查媒体类型、完整 created/data 与规范 base64，不能因未知格式就回传无效成功文档。

原生 Images 的省略格式及 PNG/JPEG/WebP 保留已有 generation SSE、edits JSON 转换；GIF/SVG 保留明确非流式限制。其他未知 output_format 保留客户端 stream 选择，不继承已知格式 workaround；协议字段、授权、资源边界继续生效，不证明提供者实际支持。扩展观察与人工跟踪见[客户端协议跟踪](../../development/client-protocol-watch.md)。

## JSON 对象顺序

客户端或上游 JSON 经解析和重新序列化时，各层对象保留收到的键顺序，包括工具 schema 的 properties、HTTP Responses / compact、SSE、WebSocket create/control 与客户端响应。已有字段替换值时保留位置，删除字段不移动其余成员，新增字段按固定组装顺序追加；本地产生的无序映射按键排序后插入。对象相等比较仍忽略成员顺序。仅顺序成为明确契约，空白、转义写法与数字词法不保证原字节回显；直接透传路径仍保留原字节。

同一输入在相同配置、授权身份与会话状态下，重复请求及进程重启后的上游 JSON 正文须字节一致。协议已有改写、客户端/上游提供的会话值和真实逐请求状态不在此被固定或伪造。JSON 接受/拒绝、重复键值选择、Decimal 数字、原有 64 层限制及 json_too_deep、斜杠转义选项不变。实现不得依赖 Foundation keyed 编解码容器保序；线上的对象序列化使用有序 writer，嵌套对象也不能绕回 keyed Encodable。此确定性不承诺真实提供者提示缓存命中；发布后的真实缓存验收由维护者执行。

## 上游 WebSocket 消息大小与单轮 HTTP 回退

成功的 Responses WebSocket 握手在两个数据入口均返回 `x-codex-websocket-max-message-bytes: 12582912`。支持该头的客户端可在上传前按其序列化消息的 UTF-8 字节数选择 HTTP，网关仍按转换后的上游载荷独立执行原生 WS 校验。该头仅说明 WS 预路由阈值，HTTP 正文上限沿用 64 MiB。

上游 `response.create` 在发送前以实际有序编码后的 UTF-8 消息载荷字节数（不计 WS framing/mask）与 12 MiB（12,582,912 字节）的请求阈值比较。原生 WS 超过该值沿既有路径拒绝，独立 HTTP 调用超过该值预路由 HTTP；此前 16 MiB 为观察到的消息边界，并非其他传输的限制：依据维护者观察到的接受/失败边界推断，非提供者稳定承诺或已证实的真实 1009，可随提供者变化调整。等于对应边界仍发 WS，超过对应边界绝不发 WS；普通请求的上游 WS 载荷只编码一次，并发送用于判断的同一份字节。writer 同时保护上游控制消息。64 MiB 入站正文上限及 `request_too_large`、共享预算、期限和除此处定义的早期 1009 外，其他真实 WS close/EOF 分类不变。

配置上游为 WS 的 HTTP JSON/SSE 独立请求，超限时仅该轮改用上游 HTTP `/responses`，复用 HTTP 编码、会话头、所选账号/认证、turn-state 来源约束、软亲和、对象归属、流式事件、用量与 finalizer；回退前未发送 WS，无第二个 attempt，不重选已准入账号。`x-codex-turn-state` 仅在既有来源校验后保留，来自文档的状态在需要时同时投影为 HTTP 头。下一请求仍按配置选择 WS。键顺序、HTTP 既有斜杠转义与相同输入字节稳定性不变；WS 专用 `type`/lane/generate 不移入 HTTP。

请求帧发送后、上游任何可能已处理的应用事件之前的明确 WS close code **1009**，也视为未处理的大小拒绝，不依赖 16 MiB 预检值。独立 HTTP JSON/SSE 在同一次已准入执行内、同一账号与认证/路由/会话/turn-state 下回退 HTTP 一次；预检及 1009 共享单轮边界，不会再次回退。rate-limit/connection metadata 不算生命周期；这些事件在响应开始前缓冲，1009 回退时不提交给客户端。生命周期标记由上游唯一 reader 在入队前更新；`response.created` 或后续响应事件之后的 1009、其他 close code、EOF/掉线均保留原行为，不能重放。回退 HTTP 自己失败时沿其既有失败路径收尾，不重选账号。

原生下游 WS 全部不做 HTTP 回退：即使未带 `previous_response_id`，input 也可能依赖连接累计上下文，且存在 lane、warmup 与并发控制语义。超限 create 在准入前拒绝，初始 turn 不建立上游 socket；后续拒绝不破坏已有 socket/上下文，可缩小输入后继续。HTTP 桥接超限且带非 null `previous_response_id` 也拒绝，不能静默删除 context；低于上限沿用原校验。对于已发送的早期 1009，原生 WS 与已通过原校验、含 `previous_response_id` 的 HTTP 续接均为已准入的 413：依 U13 结算完整零用量，不重放客户端 turn。原生客户端 socket 保持开放，后续独立小 turn 可重新建立上游连接；不承诺恢复已关闭上游的隐式连接上下文。Codex subscription HTTP 原有 `previous_response_id` 参数校验继续生效。

仅会话标签或已验证的 turn-state 路由 token 本身不禁止独立 HTTP 回退，账号约束仍必须成立。

无法等价回退的超限请求，或回退 HTTP 明确返回 413，使用 413 `conversation_too_large`，提示会话或图片过大，开始新会话或移除图片。HTTP JSON/SSE 在未提交响应前返回 JSON error envelope；已经开始的 SSE 遵循 P27 的 `response.failed`；原生 WS 使用带 `status: 413` 的 `error` 帧。网关不重放、不附 Retry-After，不触发账号健康/冷却。准入前本地拒绝只有拒绝诊断、没有 attempt；HTTP 413 的已准入 attempt 依 U13 结算明确拒绝的完整零用量、`invalid_request` 失败，不留下 unknown。HTTP 已发送后的取消/断流仍可能执行，保留既有未知责任，不能归为大小拒绝。

大小诊断只记录固定路径 `http`、`reject_native`、`reject_continuation`、`http_1009`、`reject_native_1009`、`reject_continuation_1009`、`indeterminate_1009`、`reject_ingress`、`reject_budget`，桶为 `at_most_16_mib`（≤16 MiB）、`16_to_24_mib`（>16 且 ≤24）、`24_to_32_mib`（>24 且 ≤32）、`over_32_mib`（>32）。1009 同时记录 `upstream_ws_close_code=1009`。大小诊断共用独立 16 条/60 秒预算，不记录正文、图片、精确字节数或会话内容。64 MiB ingress 与 64 MiB 共享正文预算同时生效，单个满额请求独占共享池，HTTP 声明长度/累计正文及 WS 累计帧在对应拒绝处记录大小桶；预算记录被拒绝单个正文的桶。真实上游接受边界、HTTP 对这些大小的接受情况及真实客户端组合须发布前由维护者验收，本地 fake provider 成功不能证明真实接受。已读官方客户端对 413 的重试局限见 [源码核查](../compatibility.md#大请求错误的官方客户端源码核查)。

连接级上游关闭由连接 owner 统一收尾：停止接纳新命令，各活动 lane 提交自己的错误后再关闭下游，不由首个 lane 提前取消其余错误发送。已排队但未派发的命令只归还资源；活动计数等待使用既有 10 秒期限，超时或下游已断开仍取消回收；取消后继续等待持久最终化，不以该期限强杀或丢弃账本责任。不改变 unknown、不自动重放。

Responses 首个上游事件前失败时，可记录有界诊断，包含连接或握手阶段、已知上游状态、固定原因和准入凭证版本。该日志不包含上游原文，不改变认证、刷新或转发行为。

## Codex 客户端月度用量

仅数据面精确处理 `GET /v1/usage/me`，不接受 query 和正文。每次请求使用数据 Bearer 重新认证。仅当前有效且已开启的托管 Key 可查询自身。无此能力时返回 404，超出只读容量时返回 429，读取失败为 503。管理凭证不可替代数据 Key。无上游访问、无准入与计量。响应禁止客户端缓存。

按 [Codex 0.178.0 契约](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/codex-api/src/endpoint/usage.rs) 返回 `reached` 和仅含一项的 `usage_periods`。周期 `month` 以 UTC 月初到下个月初的 Unix 秒表示。当前费用 `current_usage_amount` 和参考预算 `effective_usage_limit` 的单位为 usd，金额用带 2 至 9 位小数的字符串，无预算显式返回 null。达到预算时仅输出提醒标志。口径见[用量规范](usage.md)。

## 相关文档

[文档导航](../../README.md)

原生 Images 首响应使用独立可信启动配置 imageFirstResponseTimeoutSeconds，默认 min(600, 总执行期限) 秒，显式范围 1 至总执行期限；生成/编辑及流式/非流式统一使用，不继承普通 firstResponseTimeoutSeconds。修改后重启生效，总期限与 progress_idle 仍共用。原生 Images 与 Responses 共用本机上传完成边界。HTTP 定长请求在传输消费最后一块时启动首响应期限，流式上传在消费 EOF 时启动。图片上传开始及每次背压拉取正文块更新 progress_idle 空闲期限，停滞以 execution_progress_timeout 取消；总执行期限仍覆盖持续慢传。上传完成原子切换到 first_response 期限，早到有效事件不会被上传进度或完成信号覆盖。保持未知责任；首事件后进度期限不变。

流式原生 Images 收到 `application/json` 时只接受完整对象：非负整数 created、非空 data 数组、每项含非空规范 base64 b64_json，且无 error/type 错误文档；有界收完整后再提交 SSE，每项一个 image_edit.completed 或 image_generation.completed，created 转为 created_at，聚合 usage 仅放最后一项，结束 [DONE]。账本只观察一次聚合用量；先独立保存可信计数，再校验输出，畸形图片不丢弃可信用量。显式 status 仅 completed 可合成成功；failed/cancelled 失败，其他状态保留执行未知和部分用量，不合成完成事件。HTML、缺失或其他媒体类型不猜测为 JSON；无效、空、截断结果仍失败。图片诊断 content_type 仅取 json/sse/html/text/binary/missing/other，不记录原始头部。

12 MiB 预路由阈值以 5/12 MiB 成功与 15 MiB 上传中断的观察选择，原生下游 WS 同样采用此阈值拒绝，以便客户端沿既有 conversation_too_large 路径回落 HTTP；实际比较包含最终编码开销。HTTP 大请求沿用既有压缩策略。并未发现上游 WS 上传代码的固定 30 秒期限；不能据中断时间推断原因。WS 单个完整 frame 的 write future 失败可能发生在对端已收到全部载荷之后，无事件也不证明未执行，因此不对普通写失败/取消/EOF 新增 HTTP 重试。只有既有明确早期 1009 拒绝规则允许回退，未知仍未知。

原生 generations 的 PNG/JPEG/WebP 及省略输出格式时，按客户端 stream 选择上游媒体类型。省略 stream 或显式 false 时保留请求并发送 Accept: application/json。若上游仍返回 SSE，在同一次响应内按既有边界聚合，不追加请求。GIF/SVG 默认可尝试，改用非流式 JSON，不强制 SSE，不需要格式开关或逐账号确认配置，仍受图片启用与有效图片模型权限约束；实际可用性由提供者判定，不更换模型、不重放。普通 SVG 使用上游默认编写模型；显式非 null svg 对象暂以 400 unsupported_svg_model_selection 拒绝，不派发；当前固定 Codex 工具未暴露该选择，客户端演进后需重新对齐。扩展格式拒绝 stream=true、partial_images、mask 与 output_compression；SVG 另限 generation、n=1（或省略）、无 prompt_rewriter，400 unsupported_image_format_combination，均不派发。其他参数仍按 P27 透传。非流式客户端不接收预览，等完整流结束并验证全部完成事件后返回 200 application/json。不同图片的完成事件按到达顺序聚合 data；完成事件的 created_at 映射 created，b64_json/revised_prompt 放入 data 的图片项，其余结果元数据和 usage 保留；已有 created/data 完整结果保持字段。不得伪造缺失时间、图片或用量。编辑向上游请求非流式（客户端 stream=true 时按完整 JSON 转完成事件）。错误头状态沿原映射；非流式 SSE 内错误在提交前返回 JSON error，截断、重复投递同一完成事件或无终态均失败，已观察用量不因后续断流丢失、不重放。JSON 对象字段顺序/空白不承诺与另一种上游格式字节相同，字段和值按受测原生映射保留。显式 GIF/SVG 原生结果在提交前校验已解码格式头。格式不符返回 502 `invalid_upstream_image_format`，保留已观察用量和未知责任。校验只识别 GIF 签名或有界 UTF-8 SVG 根元素头，不解析或执行内容。真实提供者格式等价仍须独立验收。

入站 HTTP 正文超时以 408 request_body_timeout JSON envelope 结束，公开文案说明上传未完成且未转发上游；有限频率私有诊断记录请求 UUID、固定 idle/total 原因、是否收到正文、已接收大小桶和总耗时/最后读取进展后的毫秒数，不记录正文、身份、地址、请求头或路径。连接仍可写、已解析请求头且尚未提交响应时发送错误，随后关闭，不复用未读完的连接。只收到不完整请求头或空闲 keep-alive 超时直接关闭。正文读取与超时共用原子结束屏障，超时后的 buffered end 不能进入准入；活跃上传更新空闲期限但不延长配置的上传总期限（默认 120 秒）。未映射执行错误与 downstream_json_write 诊断含有界 cause：固定通道/执行/JSON/HTTPClient 分类、有限 errno 或 other，不记录错误描述、正文或路径；映射状态与 unknown 语义不变。

数据面 HTTP/1 每个请求仅交付一个响应头。流内错误沿已提交响应的正文通道写出；写入失败沿用断连与执行核对语义。旧 Swift 的出站序列告警见[归档规范](https://github.com/ximatai/codexone/blob/65624e4c45ee1f86560b7640abe42bec31a25f60/docs/reference/specs/protocol.md)。

执行失败的 cause 使用固定传输、协议与执行分类，无底层错误原文或请求正文，不据此推断根因或重放。

原生 Images 的关键根成员 model、stream、output_format、images、mask、n、partial_images、output_compression、prompt_rewriter、svg 禁止重复，按解转义后的名称识别并在派发前返回 400 invalid_json；其他入口与未知成员的既有 JSON 语义不变。扩展 generation 非流式输出提交前验证完整 JSON、JSON 媒体类型、created 与全部规范非空 base64 图片；无效结果返回 502，先保留已观察用量，不重放。
