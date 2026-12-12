# 用量治理

定义可信用量、估算、未知责任、限额与保留策略。

- U01：管理员显式 Key Token/并发限额与每账号 16 并发为阻断项；全局请求、费用、未结统计只用于观察。金额是估算，不保证真实消耗绝对封顶。
- U02：准入事务校验权限、归属、显式 Key 限额、账号并发与存储安全并记录 intent；提交前不得 dispatch。
- U03：实际、估算与未知分别记录，完整度区分 complete/partial/unavailable；缺失不能记零，运营预留不能冒充真实最大消耗。
- U04：实际超预留必须如实入账；达到显式Key当日已观测Token上限拒绝该Key新准入，全局参考预算不阻断。部分用量不能当全部结清，保留原窗口/计价版本。模型目录费率保存后，新请求采用新费率，已准入请求按准入时的费率结算，历史账本保留原金额。
- U05：账本、迟到证据与人工调整必须幂等、去重和可审计；终态移交不等于可丢弃随后观察到的可信用量。
- U06：连接、活动 turn、待核对分开管理。unknown 从进入待核对起保留 24 小时；期内迟到证据照常结算，期满审计关闭，不再占待核对容量，不估算/不记零。重启恢复 intent 为 unknown 并从恢复时起核对。
- U07：全局、主体、身份和托管Key的未结数量/金额不作为独立阻断项。人工提前关闭与期满关闭共用状态转换及 release_unknown 审计，失败整体回滚；不得伪称已查到上游真实用量。
- U08：有可信证据才展示总体消耗上界；混有未知项必须标明无法量化，本地 credit 不等于真实 token/订阅剩余额度。
- U09：核心准入/绑定/结算保留执行配额，缓存不得耗尽；实际磁盘写满按核心故障恢复，不能保证清缓存就能结算。

明确收到 Responses 未完成终态时，请求明细区分上游未完成与结果未知。只记录固定原因码或未说明标记，不存上游原文。该诊断不改变失败统计或可信用量结算。

## U10：订阅额度观测与按 Key 统计

必须从上游支持的可信额度观测获得账号窗口剩余/已用比例、重置时间与观测时间；区分主/次窗口及提供者实际含义，不把本地 token 或估算费用换算为订阅可用余额。不提供的字段标 unavailable，过期数据标 stale，观测失败不得归零或冒充刷新成功；刷新须有界，不用付费生成请求探测额度。

本地请求计数、输入/输出/缓存 token、图片用量和估算费用必须可按 Key 与时间范围查询，支持用量趋势及错误筛选。单位、时区、统计口径、迟到更新和完整度须明确，未知用量不得当作零。统计使用有界查询/聚合与保留策略，不能阻塞核心账本；Key 轮换的历史归属保持可解释。诊断不包含正文/图片，不因统计引入长期内容历史。订阅额度是账号级观测，按 Key 本地统计不得伪称提供者分配给该 Key 的订阅余额。

额度读取只对固定可信 usage 目标作被动 GET，不发送 Reserve opt-in、不消耗 reset credit、不用生成探测。最多 17 组限额（主 codex 加 16 个附加标识），可缺窗口/比例/时长/重置；额度快照保存规范化的可选额外使用积分余额（整数和小数部分各最多 18 位的非负十进制字符串，或上游明确的不限额），不保存原始 credits 对象、积分历史或私人账户字段。缺失或异常积分字段不影响套餐窗口。余额不参与执行准入、选路、自动消费或本地结算。新鲜期限 300 秒，时钟倒退不视为新鲜。失败保留最近成功值并给出失败类别和时间；不从额度单一窗口推导所有模型必然不能执行。I22 的默认关闭预热是观察后的独立生成行为，用于启动已知空闲窗口，不用生成结果替代 GET 观察。窗口 JSON 额外保存可空 resetAfterSeconds，缺失仍未知。

订阅池在 admission JSON 中保存固定 `routingReason`，请求历史只投影已知值。强归属为 `bound`，软亲和为 `affinity`，唯一可用为 `only_ready`，唯一最少在途为 `least_active`，同等条件打散为 `balanced`，额度数据不可比为 `quota_fallback`，仍有余量优先为 `available_quota`，较早重置优先为 `soonest_reset`。无证据时为 null。不保存候选清单、额度值或原始响应。

额外使用积分历史复用同一次额度读取。按账号每五分钟保存最近一次成功的数值余额，保留七天；失败、缺失和不限额不写数值。缺少五分钟桶时分段，展示近七天时将一天前的连续数据按小时合并并保留段首尾。余额相同仍保留读数。独立表随快照保存，旧库升级后开始采样，历史不参与执行准入、选路和结算。

统计按准入 UTC 秒、左闭右开小时边界，最多 31 天/744 点、明细 100 条；界面以实例业务日起止日包含两端，映射至业务次日零时结束。按 Key、模型、mode、用量状态和固定失败枚举筛选，失败终态与用量完整度独立；终态失败仍可有完整用量。超过 JS 精确整数范围的累计指标用十进制字符串传输。部分或缺失证据的已有数值标下界；全部缺失返回 null，不填实际零。历史缺少精确时间的记录单列，不伪造小时；轮换和迟到证据保留原时段/标识，不重复统计证据 revision。

全时间治理暴露只受 Key 筛选，不受时间、模型或错误过滤；区间查询不会退款或释放 unknown。单个只读 WAL reader、一个在途统计、1 秒 SQL 扫描预算，50 ms busy 等待，取消中断查询；不占核心 writer 队列。已识别 Key 的合法请求在准入前失败时只记脱敏诊断，已提交 intent 不重复记拒绝。诊断保留 30 天/最多一万条，压力/存储失败可缺失，不当作全部流量或账本；不消耗核心治理审计预留。

客户端用量回传保留未知字段和相对顺序；input_tokens_details.cache_write_tokens_details 的已知 ttl_30m_tokens 与 ttl_12h_tokens 仅保留非负整数，畸形已知计数局部省略。这些 TTL 明细不新增计量证据、不参与 Key 限额或费用计算，具体投影边界见[协议规范](protocol.md)。

准入前的 `400 unsupported_backend_parameter` 属于明确本地参数拒绝，诊断 failure 为 `invalid_request`，不计入已准入请求或未知执行。该分类只作用于新增拒绝诊断；旧 indeterminate 行不重写，也不据此推断旧请求命中了哪个参数。已存在同 request_id 的 attempt 时仍不插入拒绝诊断。

管理员用量查询支持 `rejectedOnly=true`。日期、Key、模型、模式和失败分类沿用现有过滤规则；明细只包含准入前拒绝，原因汇总覆盖完整过滤结果，独立于当前分页。新诊断保存可空的固定子原因，由分类派生请求校验或账号路由阶段。子原因只保存枚举。拒绝诊断不持久化任意文本、请求正文、参数对象或凭证。历史无子原因时保持未知。点击原因组可用 `rejectionGroup=<错误分类>:<子原因>` 缩小明细查询，历史缺项使用 `unrecorded`；参数仅可与 `rejectedOnly=true` 一起使用。返回汇总时恢复原筛选、页码和滚动位置。

已认证的 Responses 模型和推理档位拒绝在诊断行只保存通过 [P10 标识校验](protocol.md#p10重试超时与外部错误) 且由当前可信模型目录确认的模型。未确认模型仍可按请求 ID 查私有日志。档位保存已知值或固定的 `missing`、`invalid` 标签。只有旧顶层档位字段导致拒绝时，推理列才展示该字段的投影。其他拒绝使用标准 `reasoning.effort` 字段。失败映射使用模型不可用或请求无效，子原因区分模型不可用、推理档位未提交、无效、未获允许和旧字段。管理接口复用 `model`、`reasoningEffort` 和 `rejectionReason`，模型及推理筛选可查询有对应值的拒绝记录。旧行缺项仍显示未记录。记录仍受 30 天和一万条上限约束。

实例业务日由 `CODEXONE_BUSINESS_DAY_OFFSET` 定义，缺省 UTC，仅接受 `UTC` 或 −12:00 至 +14:00 的 `±HH:00` 整小时偏移；不支持半小时时区和 DST。Core 使用向下取整和溢出检查，UTC 时间戳不变。重启采用环境值，无数据库设置或迁移；当前限额与精确明细按新日界重算，不补偿、不中断已准入执行。新窗口为 `business-day-<startUnixSeconds>`，事务最终确定窗口和准入秒并返回执行上下文，旧 `utc-day-*` 继续读取。

`usage_daily` 及 rollUp 保持 UTC 日期；UTC 日期 D 的汇总计入当地日期 D，范围 [S,E)、偏移 o 读取 day_epoch∈[S+o,E+o)。总量保留，超过 90 天的数据日界近似。Key Token 限额另保守纳入覆盖业务日起点的 UTC 汇总行；全时间 ID 与最近使用不重分桶。通用 usage 保持 UTC 小时网格、滚动 24 小时与保留时长不变；到期日期仍独立使用 UTC。

## U11：执行模式与历史记录

持久 admission 区分 generation、warmup、compact、priming；历史 JSON 缺失 mode 按 generation 解释，不改写旧记录。预热/压缩必须可独立统计，不混充普通生成次数；前三者计入本地统计与显式 Key 限额。priming 按 I22 使用内部主体，计入总体/账号统计、费用和未知暴露，不归到任意客户端 Key，也不消耗其限额。用量完整度继续按可信字段解释，预热或压缩成功返回不等于零消耗，缺失证据保留 unknown。

## U12：Key 本地治理窗口

托管Key仅tokens/active两项限制，均显式为1–10^12整数或null。tokens按准入业务日累计输入（含缓存）加输出，缓存不重复累加；原生图片使用图片输入/输出Token观测，兼容零不算真实观测。准入事务累计attempts与usage_daily中已观测数量，达到上限拒绝该Key后续请求，已准入请求继续，不做Token预留或绝对封顶保证。缺失/部分用量仍为未知，仅累加已知下界，不把未知补零或自动重发。迟到证据归原准入日，轮换与重启不清零，并发限制与账本未知责任保持。旧请求次数不会自动转换成Token限额。

新 admission 保存模型及 Key revision；历史记录缺失字段时标为不可用，不猜测模型或改写旧记录。金额仍是估算费用，Key 的日预算不是订阅余额或真实消耗硬上界。

图片工具用量与宿主响应 token 分开记录和展示，不将工具 token 加入宿主 token 总数；费用按两份显式映射费率分别估算。缺少工具输入/输出用量时保持部分证据、unknown 和对应暴露，不能用图片已返回推导完整结清。图片工具指标为可空，历史缺失不补零。

原生 Images 无宿主执行，usage.input_tokens/output_tokens 映射 imageInputTokens/imageOutputTokens，input_tokens_details.text_tokens/image_tokens 如有则分别记录 imageInputTextTokens/imageInputImageTokens；有效 data[].b64_json 数量记录 images。多张 SSE 图片完成事件的用量按请求级累计快照逐字段保留可信最大值，重复的聚合计数不相加，图片数量累计；后到有效计数补足此前缺失，不因另一张图片畸形而丢弃。显式非终态结果只能提供部分证据，保持 unknown，不能推断请求已结束。按图片模型费率估算；缺失或畸形计数为不可用，不能以零替代，缺完整输入/输出计数保持 partial/unknown。结果有效性与结算完整度独立：200 空 data/非 JSON 结果失败，仍保存可信 usage。统计中 Images 不适用的宿主 token 及完全缺计数的费用返回 null，不把内部兼容计数当观测。沿用 usage JSON 的可选指标，不修改数据库 schema 版本或回填历史。

管理产品化只增加观测：`GET /api/usage/keys` 返回当前托管 Key（最多256，包含 enabled 启用状态）；可选 includeArchived 默认 true，首页传 false 时在 SQL 分组和容量限制前过滤归档记录；密钥管理保持默认以保留归档摘要。返回项包含 业务日当日左闭右开窗口准入数、succeeded/failed/cancelled 终态数、unknown/在途待核对数、已观测估算费用及全时间最近准入时间。缺失费用/时间为 null；取消单独保留在用量报告，不计入 failed。摘要与 options/明细共用有界只读 reader、单在途及扫描/取消预算。轮换不清零。

用量 options 保留 `keys` ID 数组，新增 `keyOptions: [{id, principal}]`；明细新增可空 `principal`，按当前托管 Key 元数据连接，删除或未知 Key 为 null；priming 返回固定内部 principal。新增可空 `firstEventMilliseconds`、`totalMilliseconds`：从准入后执行上下文开始，以单调时钟观测首个上游事件及执行退出；无首事件为 null。仅新执行在既有 outcome JSON 存储，历史缺失为 null，不改 schema、不参与用量证据比较、计费或治理。首事件指解析出的流事件/WS消息，非流式指收到完整响应；不是下游首 token 时间。

## U13：输出前明确拒绝的零用量证据

“缺失证据不得记零”的唯一提供者拒绝例外：Responses/compact/Images 收到 HTTP 4xx 响应头（含429、正文不可读），或提供者 WS 握手4xx；以及 SSE/WS 首个解析事件为 error/response.failed，且有明确4xx状态或已识别的请求/权限/认证/额度错误码，没有输出条目或delta。状态存在时以状态为准，5xx不能被错误码改成零费用。已识别码包括 invalid_request_error/invalid_request、permission_denied/access_denied、model_not_found、content_policy_violation、unsupported_parameter 及既有认证/限流码；未知机器码不足以证明拒绝。首个非拒绝生命周期/未知事件也关闭此证据入口，采取保守边界。

请求 WS 帧发送后、尚无响应生命周期事件时的明确 close 1009 也是未处理拒绝证据；连接 metadata/rate-limit 事件不关闭此专用门控。原生 WS 或连接续接 HTTP 因此失败时记完整零用量、`invalid_request`，无账号健康惩罚。独立 HTTP 可在同一次准入内回退 HTTP 一次，此时不能先写零用量或失败 outcome，最终采用 HTTP 结果和用量；HTTP 明确 413 则记完整零用量。1009 在生命周期事件后、其他 close、EOF 保持既有未知责任。

压缩 HTTP 在响应生命周期事件前的 415 依 P10 同账号、同 attempt 明文重发一次；协商阶段不先写零用量、失败或 unknown，最终按明文结果结算。重发再次 415 与 400 不重发，仍采用明确拒绝证据；其他状态、断开与超时不得据此重发。

上述执行记 settled、outcome failed，failure 保留既有分类，可信计数及费用为0、完整度complete，usage JSON 可选 `providerRejectedBeforeOutput: true` 注明依据；最终化释放预留和未知暴露。原生Images的图片计数为0，宿主token仍不适用、查询返回null；费用为可信0。拒绝不自动重放。无 schema 变化，历史 unknown 不回填。5xx、超时、断线、取消、已有输出后的错误、代理CONNECT拒绝或无法确认依据仍沿用 unknown/partial；已有可信用量不被清零。查询中可见真实零费用，不使用缺失值替代。

握手失败的可信拒绝证据及健康分类须在通知并行执行任务结束前记录到执行上下文；随后本地任务取消不得覆盖已观察的失败分类或丢弃该证据。沿用既有首次结果和上游事件门控，不等待数据库最终化，不新增重连或重放。

## U14：管理趋势与筛选合计

按日序列提供最近1—31天（缺省7、含今日业务日）的已准入账本分桶，按Key/模型可筛选；请求、成功、failed、cancelled及非空failure分类独立计数，指标与逐条账本同口径，历史缺失不补零。尚无终态不记成功；拒绝诊断不混入该序列。现有查询totals提供所有筛选匹配项的合计与可空平均/P95首事件耗时、平均总耗时，不受分页影响。P95用非空样本nearest-rank；耗时不参与结算。进行中仅列intent，最多200条，不含正文/凭证；运行时未知观测保持未知。查询继承单只读快照、容量、超时与取消约束。API字段见[管理面](control-plane.md)。


## 未结执行人工释放

管理员可通过 `POST /api/executions/unknown/release` 人工核对关闭未知责任（解除显式 Key 的未结占用）。请求必填非负整数 `beforeUnixSeconds` 和 `expectedCount`，拒绝未知字段。在单一写事务内计数 `state=unknown AND created_at_epoch < beforeUnixSeconds`，不等于 expectedCount 返回 409，匹配则以 settled + closed_unknown_at_epoch 编码“已关闭·用量未知”，追加一条 release_unknown 治理审计。审计含截止时间、释放数量和执行时间；审计失败与状态修改共同回滚。0 条匹配可成功。intent、已有 settled、截止时间相等及之后记录均不变。

释放保留 outcome/failure 和可信用量证据，不补零、不产生估算；用量查询继续显示 unavailable，已有部分数值仅作为下界保留。unknown 及未结暴露计数相应减少。迟到部分证据不重新占用已释放容量；迟到完整可信证据仍可将统计修订为 complete。期满关闭由 Runtime 单一顺序 owner 每 60 秒处理最多 100 条，按 unknown_since_epoch ≤ now−24h 选择；审计 reason 区分 manual/reconciliation_expired。API/snapshot 投影状态 closed_unknown；完整迟到证据清除关闭标记，部分证据保留下界且不重新占用容量。迁移把既有 unknown 按结果时间/准入时间/迁移时间初始化核对起点；既有 settled 且非完整证据映射关闭标记。

### U10 补充：请求参数观察

准入将 Responses 的 reasoning.effort 与 service_tier 记录为现有 admission JSON 的 reasoningEffort、serviceTier；字符串须匹配 `[a-z0-9_-]{1,32}`，非法/超长/非字符串（含显式 null）记为 other，缺失语义为 null。requestMetadataRecorded=true 区分新请求未指定与历史无字段；可空值在持久 JSON 中可省略，管理 DTO 显式返回 null。原生 Images、预热与压缩无对应字段时同样为 null，不补写历史，不改 schema。此元数据仅观察，不改变转发内容、权限、准入判定或结算。

Codex 的 Persistent 请求在账本和查询参数中使用顶层原值 `disabled`。管理台在用量明细中同时标明 Persistent 与原值，方便按原值筛选。该标签不证明上游采用的推理方式。

Rust 网关按 [P16](protocol.md#p16受控模型目录) 授权时使用经校验的有序档位事实。有效授权值只用于准入，`admission.reasoningEffort` 继续记录顶层请求值。上游实际推理档位须有独立可信证据，目前无账本字段。现有诊断、历史记录与 schema 延续既有格式。

`admission.serviceTier` 记录准入时的请求档位，包含 [按 Key 请求 Fast](control-plane.md#按-key-请求-fast) 时写入的 `priority`。首页进行中投影使用该值，当它为 `fast` 或 `priority` 时显示闪电并提示“已请求 Fast”。历史明细根据可信终态保存的 `outcome.actualServiceTier` 显示上游实际档位。该值为 `fast` 或 `priority` 时显示实际 Fast，缺失时显示“未确认”。费率、Token 计量和额度沿用原有规则。

可信上游终态提供 service_tier 时，按相同规则记录 outcome JSON 的 actualServiceTier；缺失为 null，与请求值独立，不从请求推导。查询字段/筛选与界面默认说明见 A13 补充。记录中不包含正文或任意参数对象。

## U15：保留、汇总与参考阈值

全局 UTC 日请求 10000、估算费用 1000000000 微美元、明细 100000 行为参考阈值，达到 80% warning，超过只标明已超过参考上限。未知质量提醒用最近 1 小时准入数作分母，非客户端取消的 unknown/closed_unknown ≥10 条且比例 ≥20% 时 warning。每账号 24 小时峰值并发 ≥16×80% 时 warning；最近 10 分钟 ≥60 条且 ≥过去 7 天相同滚动时段计数中位数×5 时 warning（无历史视为 0）。quota_high 附最近 5 小时前 5 个 Key 的已观测费用下界、请求和缺失计数；不自动禁用或限流。

已结算/关闭且准入早于 90 天的记录由 Runtime 每轮最多 100 条，在同一事务内汇总至 usage_daily 后删除 evidence/attempt；intent 和核对中 unknown 永不按明细保留期删除。仍有有效绑定的明细暂缓删除。日汇总按 UTC 日×Key×模型×模式，并细分结果/失败/完整度/用量未知；保存全部可空指标的和、计数、最后使用时间，全部缺失仍为 null。日序列合并明细/汇总，Key 最近使用跨两者取最大；小时报表和请求详情仅含保留的明细，不将日汇总伪造为小时观测。unknownReasons 含固定失败枚举或 unspecified，usageUnknown 区别于尚待核对 unknown。日汇总长期保留，不含正文/对象 ID；其物理容量由存储水位保护。

每个新绑定保留 30 天，成功准入的续接/可信重发续期；只读查询不续期。迁移时所有旧绑定获 30 天宽限。到期立即拒绝读取，同一维护 owner 小批删除，不改变相关执行的核对期。此数值是本次建立的基线，既有文档此前只有“覆盖续接期”的原则要求。

关闭审计保留 90 天、每轮最多清理 100 条；它与其他维护审计的 1000 条容量隔离，自动关闭不会耗尽恢复/密钥操作的审计预留。其他审计保留原契约。存储压力非 normal 时整个可选维护暂停；恢复 normal 后由持久状态继续。每轮空闲页 ≥5% 时至多 incremental_vacuum(32)，不在在线维护中执行全库 VACUUM。

## 重置卡与观察边界

订阅配额可附可空的重置卡可用计数，仍是观察值，不改变本地 Key 用量、账本、预算或 unknown 责任。使用重置卡只请求提供者重置窗口，不回退本地累计用量、不伪造退款。列表和消费不进入生成用量；独立消费审计及到期调度见 I21，管理与结果解释见 A18。官方客户端 `/usage` 菜单透传和用量压力自动使用不在此能力范围。

## 大请求拒绝与回退

上游 WS 超限的本地拒绝发生在准入前，不建立 attempt/预留，仅记录 `invalid_request` 拒绝诊断。超限单轮 HTTP 回退复用一次正常准入；上游明确 HTTP 413 在无输出/事件时按 U13 结算完整零用量（`providerRejectedBeforeOutput`），结果为 `invalid_request` 失败；不是 unknown，也不更新账号健康或冷却。早期1009的回退与预检回退使用同一账号、同一attempt。回退已发送后的取消、超时与不明确的传输失败仍沿用未知责任，不借大小预检推测未执行。

SVG 响应若携带非 null svg_usage，表示另有作者模型用量，按下述独立作者计量和价格覆盖契约处理；原 svg_usage 随响应回传，缺失作者证据不当零。

## 协议扩展与图片部分计量

客户端回传与内部可信计量分离。未知 usage 明细不参与计量，也不因新增分解明细就否定已有权威总数；已知畸形字段只使对应观测不可用，不拒绝合法产物、不抹掉其他计数。Responses 图片工具的多图片计数保留各有效值小计，任一缺失/畸形或输出组件未覆盖时保持 partial；明确完成且无图片的已知输出保留可信零值。

Responses 顶层、图片条目以及原生 Images 结果/图片项的独立 svg_usage 按下述作者契约解释；不将任意 JSON 存入账本，不混入宿主/渲染 Token，不回填或重算历史。

## 相关文档

[文档导航](../../README.md)

首页仅展示当前业务日有准入的未归档托管 Key，无“全部”切换，保留已停用标记。按已观测 Token 降序，同量按当日最近准入秒倒序及 keyID 升序；每次刷新采用完整快照，保留 Key 身份/焦点/详情，失败标陈旧，跨日旧窗口明确标注。活动时间按业务日列出最早和最近准入时刻。其余列为 Key、请求、失败率、Token、生图张数和缓存命中率。名称后备 principal，内部 legacy-p-* 仅在详情显示；非零执行中在名称旁，取消和结果未明始终可见。结果未明=admitted−succeeded−failed−cancelled−inFlight，不用 pending 推算。

失败率=failed/(admitted−cancelled)，取消/执行中/未明不计为失败；仅扣除取消后至少 20 个请求、failed≥5 且失败率≥20% 时橙色强调单元格。失败链接携 Key、摘要起止业务日期及 outcome=failed，点击时不重算今日。outcome 精确筛选只包含已准入且 kind=failed 的执行，排除准入前诊断；与 failedOnly/state/failure 按 AND，failedOnly 原有较宽语义不变。

Token 与限额共用治理投影，部分证据显示已观测下界。缓存率=已观测宿主用量的 SUM(cached)/SUM(input)，无用量请求不进入分母且不使已有率变成 dash；tooltip/详情说明缺失，只有无已观测输入（含输入合计0）为 dash，真实0%保留；原生 Images 不适用宿主缓存。计数/比率用整数与 BigInt 保真，不平均逐请求百分比，拒绝缓存大于输入。单快照分组读取，禁止每 Key 追加统计请求或查询。


大屏首页将生成就绪检查与管理连接状态合并到运行状态面板，账号并发随订阅账号展示。Key 摘要新增 inFlight（当日 intent 数）；结果未明为 admitted 减 succeeded、failed、cancelled、inFlight，不根据用量 pending 推断结果。

进行中只读投影补充可空 reasoningEffort、requestMetadataRecorded，来自既有 admission 元数据；显式强度原样显示，参数已记录但缺少强度显示未指定，历史未记录显示未记录，不推断实际生效值。列表独立显示 Key、模型/模式、推理强度、订阅账号、运行时长与首事件；首事件不代表生成完成。

首页明确账号 ID 的详情入口使用首页 account 查询参数就地打开复用的账号详情抽屉，不切换到订阅账号模块；关闭只移除该参数，保持滚动和其他查询字段，刷新/浏览器历史可恢复选择。账号不存在、未启用或读取失败在抽屉中反馈；会话失效清理所选账号。账号操作仍沿用管理授权、CSRF、取消与未知结果约束，变更后刷新首页观测。

## SVG 作者计量与价格覆盖

SVG 作者输入、输出 Token 与宿主/渲染计数分别保存，reasoning 是作者输出的明细，不重复累计。根 svg_usage 为累计快照，优先于条目；没有根时只确认单项，多项语义未确认则保留最大可信下界并标不完整，不相加。实际产生 SVG 而缺少作者证据保持未知，合法产物仍可返回。作者模型仅作有界计量标识，不授予调用权限。

Key 每日 Token 沿用 Responses 宿主或原生 Images 渲染的基数，额外累计作者输入＋输出；缓存和 reasoning 不重复累计，不改变 Responses 渲染口径，历史不回算。

计数 completeness 与 priceCompleteness 独立。作者计数完整、费率未配置时可结算计数并消耗额度；价格标 partial（已有估算下界）或 unavailable（无可信价格）。作者费率仅取可信配置精确模型映射。明细、合计、归档日汇总和费用提醒保留该区别；缺失作者计数不补零。schema v12 保留作者计数及日汇总价格未知次数，升级/回退遵守 O16。
