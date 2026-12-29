# 备份恢复与升级回退

保留账号解密依赖和执行责任，避免把旧快照误当作安全回退。

## 前提

操作前阅读目标版本发布说明顶部的“升级注意”，保存当前不可变镜像引用、配置、完整 bundle 和对应的全部账号主密钥。备份和主密钥分开异地保管。

新版维护工具在切换到未声明 `modelGroups` 的镜像前只读核对目录和活动路由表，停机后再次核对。检测到多选或无法确认时不切换。请同步更新维护工具，旧脚本和手工替换镜像没有这道保护。旧版不使用后台发现、列表观测与配置历史，旧版保存目录可能丢失后台发现开关。

使用模型多账号范围后，即使 schema 同为 v19，v1.26.71 及更早版本也不能加载含多账号数组的目录。切回前在新版本「模型目录」检查已启用和已停用模型，逐一将多选改为单账号或自动调度，核对账号范围后再备份并切换。若要保留原有限制，优先改为单账号。

## 备份与恢复

Compose 默认使用独立 backups 卷，启动 10 分钟后首次备份，随后每轮结束等待 24 小时，保留 7 份通过自检的 bundle。同机卷不能防止主机或磁盘丢失，定期检查首页提醒并演练异地恢复。

离线维护先停服。`codexone --backup <new-absolute-bundle>` 导出一致性 bundle，`--verify-backup <absolute-bundle>` 检查完整性和解密依赖。恢复使用全新空数据目录和原密钥，执行 `--restore <absolute-bundle>` 后进入维护态；按[快照维护](../operations/snapshot-maintenance.md)核对缺失区间与审计基线，换发 Key、重新授权账号，再恢复接单。不要直接复制旧数据库覆盖在线库。

### 单账号离线迁移

迁移命令由网关离线二进制提供。先排空并停止正常 `gateway` 容器，确保只有一个维护容器打开数据卷。标准 Compose 安装可直接运行以下命令，迁移包放在备份卷中，便于用 Docker 工具取出并复制到另一台服务器。

```sh
docker compose stop gateway
docker compose run --rm --no-deps gateway \
  /usr/local/bin/codexone --account-export \
  /var/backups/codexone/account-migration.pkg ACCOUNT_ID

docker compose run --rm --no-deps gateway \
  /usr/local/bin/codexone --account-import \
  /var/backups/codexone/account-migration.pkg
```

如果已经启动了仅用于维护的唯一 `gateway` 容器，可使用等价的 `exec` 入口。

```sh
docker compose exec gateway /usr/local/bin/codexone \
  --account-export /var/backups/codexone/account-migration.pkg ACCOUNT_ID
docker compose exec gateway /usr/local/bin/codexone \
  --account-import /var/backups/codexone/account-migration.pkg
```

不要对正常运行并持有数据库锁的网关执行迁移命令。默认命令需要保留 TTY 才能从 `/dev/tty` 读取隐藏密码。需要由 SSH Agent 代操作时，可以把密码通过受控文件描述符传入，密码不会出现在参数、环境变量或日志中。

```sh
# Docker 场景把密码文件重定向到容器 stdin，容器内使用 FD 0
# -T 表示非交互模式，密码不会进入命令参数或环境变量
docker compose exec -T gateway /usr/local/bin/codexone \
  --account-import /secure/account-migration.pkg --password-fd 0 \
  < /secure/migration-password
```

直接运行二进制时，也可以把受控文件描述符传给命令，例如 `codexone --account-import /secure/account-migration.pkg --password-fd 3 3</secure/migration-password`。`--password-fd` 只接受 0 到 1024 的文件描述符，输入只读取一行且不会回显。迁移包只允许当前运维用户读取，文件权限应为 `0600`。确认目标端成功导入并完成核对后，删除源端和目标端的迁移包及密码临时文件。

## 用安装工具切换同库兼容镜像

`codexone-ctl.py` 适用于标准 Linux amd64 Compose 安装，要求 Python 3、Docker、Compose、当前网关正常就绪，以及新旧发行镜像都能安全读写同一份 v19 账本。**先读升级注意，确认凭证信封、模型、Key 规则和恢复状态兼容。** 结构号相同只能通过第一道检查。发生迁移、恢复未核对、服务未就绪或安装模板经过定制时，请走下文的人工流程。

**更新 v1.26.65 和候选版附带的维护工具。** Docker CLI 26.1.4 不接受旧工具使用的 `stop --timeout`，Compose 2.27.1 不接受 `run --pull`。请使用 v1.26.66 或更新版本配套的工具和模板。若之前停机报错，先检查容器、镜像和暂停状态。若容器已经停止，核对 `.env`、切换记录、挂载卷和备份结果，再决定如何恢复。不要重跑不确定的切换或解除他人发起的暂停。

旧安装请先保留原模板和脚本，再将目标版本的 `deploy/compose.yaml`、`deploy/compose-install.py` 和 `deploy/codexone-ctl.py` 一起更新到私有安装目录，核对自定义设置，保持安装所有者和 0600 文件权限。不要覆盖 `.env` 和 `secrets`。网关服务使用 `pull_policy: never`。手工运行前请先拉取并核对目标镜像。维护工具会在停机前检查生效的策略，明确指定目标 digest 时会提前拉取。请在安装目录以目录所有者身份执行。先按[发布验证](../development/releasing.md)核验来源证明和摘要，将 `RELEASE_DIR` 指向已核验的发行附件目录。

```sh
image="ghcr.io/ximatai/codexone@$(cat "$RELEASE_DIR/image-digest.txt")"
python3 codexone-ctl.py check --image "$image"
python3 codexone-ctl.py upgrade --image "$image"
```

账号池的上游传输可通过同一维护锁安全切换。该操作会排空请求、创建独立备份、原子更新 `secrets/pool.json`、重启并验证网关；失败时恢复原配置。

```bash
python3 codexone-ctl.py transport --upstream-transport websocket
# 或切回 HTTP
python3 codexone-ctl.py transport --upstream-transport http
```

传输方式是账号池级别设置。切换为 WebSocket 前须确认反向代理和出站代理都允许 WebSocket 升级。

- `check` 核对唯一安装标识、卷名、运行镜像、平台、构建信息、启动时间对应的容器和健康状态。指定已核验的 GHCR digest 时会拉取目标镜像并用无网络的临时容器读取版本与结构，也可使用已在本机的 `sha256:…` 镜像 ID。普通标签和 `latest` 不可用。此步骤不切换服务。
- `upgrade` 仅接受更高版本，包含同一版本的候选版到正式版。工具独占本次维护，发起本地暂停，等待在途归零再停机。v1.26.64 等旧版还没有排空接口，必须在反代和所有直连入口停止新流量，确认在途全部结束后，改用 `python3 codexone-ctl.py upgrade --image "$image" --traffic-stopped`。验收通过后才重新开放入口。该参数不能跳过新版排空。
- `backup` 单独执行排空、停机、完整离线备份与校验，然后重新启动原镜像。每次切换也会自动执行备份和校验，在备份卷中生成独立的 `upgrade-…` 目录，输出可用于异地归档的 bundle 路径。离线副本的轮换需要单独启用下述宿主任务。
- 工具只替换 `.env` 的 `CODEXONE_IMAGE` 一行，先检查配置，再核对新容器、卷、运行版本、管理面存活与数据面就绪。排空和启动等待默认各 120 秒，可用 `--timeout` 调整。已有暂停、排空超时、容器替换或重启时不会继续切换。
- `python3 codexone-ctl.py rollback` 使用 `.codexone-rollback.json` 中最近一次成功切换前的本地镜像，仍先备份当前库。若将切回 v1.26.64，请先在管理台把调度改为继承服务配置。旧版不使用动态调度，写目录时会忽略并丢弃新字段。回退没有降库或自动恢复快照。
- 若已启用「额度进度均衡」，回退至不识别该策略的版本前，先在当前管理台保存「继承服务配置」并核对生效结果。旧程序无法加载仍启用新策略的目录。若最近五次模型配置快照中仍含新策略，旧版可能暂停配置历史和恢复功能。回退前核验独立备份，不要用旧快照覆盖当前账本。
- 支持续接交接的网关在正常停机时分别保存续接来源和普通会话偏好摘要，下一次启动消费这批记录。旧版可能无法消费其中一张或两张表。请用支持两张交接表的配套工具回退，维护工具在备份校验成功后、启动旧版前清除交接表。人工降级时，在网关停止且已核验备份后，于现有账本执行 `DROP TABLE IF EXISTS turn_state_handoff; DROP TABLE IF EXISTS session_affinity_handoff;`，再启动旧镜像。恢复备份会自动清除交接表。
- 备份或校验明确失败时，工具尝试重新启动原镜像。目标检查或启动明确失败时，确认可安全停止目标后尝试切回原镜像，并以非零状态报告本次切换失败。命令中断、超时或容器状态不明时应保持入口隔离，检查 `python3 compose-install.py ps --all`、`.env`、备份、暂停状态及 `.codexone-pending.json`。尚有待处理记录会阻止下一次切换。按下文核对实际运行镜像和账本，完成手工处理后将记录移出安装目录归档。不能确认结果时不要强停、清卷或反复切换。

本地维护命令可通过 `python3 compose-install.py exec -T gateway /usr/local/bin/codexone --drain-status` 检查，`--drain` 暂停，`--resume` 仅解除宿主机暂停。避免在工具执行中并行运行这些写命令。重启会清除进程内暂停，不能替代反代停流。

## 空闲时自动升级

标准 Linux amd64 Compose 安装可主动启用定时升级。使用包含 `--drain-if-idle` 的网关和同版宿主维护工具，较早的网关先按显式镜像流程升级一次。宿主需安装 GitHub CLI 2.102.0 或更新版本。定时任务以 root 运行，可匿名获取公开来源证明并使用 GitHub CLI 验证签名，无需在宿主保存 GitHub 凭证。

```sh
python3 codexone-ctl.py check-latest     # 验证当前正式镜像并检查更新，可提前拉取镜像
python3 codexone-ctl.py upgrade-latest   # 立即尝试，排空后备份并切换
```

两个命令都要求最新版从当前精确版本明确声明同库升级和回退兼容。工具核对实际安装镜像与来源正式版身份，再验证目标的镜像摘要、带正式标签的完整发布工作流身份、证书中的正式仓库 ID 及源码提交，从该提交读取声明。官方镜像可使用发布 digest 或其本地镜像 ID。跳过多个版本或需要迁移时，请按升级说明用 `upgrade --image`。当前是候选版或发布者尚未标注兼容时，也走显式镜像流程。

启用前以定时任务的运行身份执行 `check-latest`。即使当前已是最新版，该命令也会验证当前镜像的来源证明。使用 root 所有的私有安装目录及宿主脚本，确认路径各级均不可由其他用户写入。将 `deploy/codexone-upgrade.service` 中的 `@INSTALL_DIR@` 替换为安装目录绝对路径（只用字母、数字、斜线、点、下划线和短横线）。把替换后的服务文件及 `deploy/codexone-upgrade.timer` 安装到 `/etc/systemd/system/`。建议先手动启动一次 service 看日志，再启用 timer。

```sh
systemctl daemon-reload
systemctl start --no-block codexone-upgrade.service
journalctl -u codexone-upgrade.service -n 30
systemctl enable codexone-upgrade.timer
systemctl start codexone-upgrade.timer
systemctl list-timers codexone-upgrade.timer
```

每半小时检查一次。切换前观察一分钟，比较网关活动序号，并检查上传、等待准入、已准入执行和控制请求。空闲检查和临时暂停在同一个准入屏障完成。期间有活动、已有暂停或竞争到达的请求时，本轮跳过。自动暂停只允许本次维护持有者解除。若应答丢失，工具尝试解除本次暂停，网关最迟四分钟后自动恢复准入。在备份和容器切换期间，随后抵达的请求可能暂时不可用。磁盘容量须能容纳候选镜像和每次切换的完整离线备份，可配合下文的备份保留任务。

定时切换失败后，systemd 会将本轮记录为失败。查看 journal、含最后维护阶段的 `.codexone-auto-upgrade-attempt.json` 和可能存在的 `.codexone-pending.json`。备份命令超时后，只有确认对应的离线容器已停且无人使用数据卷时才会重启旧服务。候选反复崩溃时先停用该候选的重启策略，再按实际容器状态排空或确认已停止，条件满足后回退。当 Docker 操作结果仍不确定时保留现场供人工核对。确认现场后，可手动运行 `upgrade-latest`；成功后工具清除自动尝试记录。若改走人工流程，待核对容器、镜像、暂停状态和备份后再将自动尝试记录移出安装目录归档。停用时依次执行 `systemctl stop codexone-upgrade.timer` 和 `systemctl disable codexone-upgrade.timer`，等正在执行的维护自行结束。

## 宿主机备份保留

适用于可信的 Linux 本机 Docker 卷和标准私有安装。以 root 在安装目录运行。已有安装先从匹配版本的源码复制 `deploy/backup-retention.py`，权限设为 0600。保留安装目录中的 `.codexone-retention.json`，迁移或替换安装目录时一并转移。

`python3 backup-retention.py list` 只读列出离线副本的完整清单 SHA-256、分类、创建时间（Unix 秒）和数据库字节数，末行显示预计回收的数据库字节数。按时间保留最近三份升级备份（`upgrade`），当前回退副本（`rollback`）即使更早也保留。`expired` 将在下次清理时删除。未登记的手工备份（`manual`）永久保留。锁定（`locked`）还阻止工具手动删除，不限制宿主机管理员直接操作文件。

```sh
# ID 为 list 输出的第一列，每条命令单独按需使用
python3 backup-retention.py lock "$ID"
python3 backup-retention.py unlock "$ID"
python3 backup-retention.py delete "$ID" --confirm-delete "$ID"
```

旧版独立备份也使用 `upgrade-` 前缀。仅对已查证用途的历史升级副本执行 `python3 backup-retention.py register "$ID"`，登记后即参与轮换。先查看列表，再运行 `python3 backup-retention.py prune`。删除不可撤销。当前回退记录会随清理自动登记。若暂停任务期间连续切换，多次切换间遗漏的副本按手工备份保留，须另行核对。

启用自动任务前，确认安装目录、其中的宿主维护脚本、私有安装配置均由 root 所有，路径各级均不可由其他用户写入。运行时卷和运行时读取的密钥文件继续由 Compose 配置的非 root UID 管理。将源码 `deploy/codexone-backups.{service,path,timer}` 三个模板中的 `@INSTALL_DIR@` 替换为安装目录绝对路径（使用字母、数字、斜线、点、下划线和短横线），以同名文件安装到 `/etc/systemd/system/`。执行以下命令。

```sh
systemctl daemon-reload
systemctl enable codexone-backups.path codexone-backups.timer
systemctl start codexone-backups.path codexone-backups.timer
systemctl list-timers codexone-backups.timer
journalctl -u codexone-backups.service -n 20
```

回退记录变更时检查，开机五分钟后及此后每小时补查。任务失败时检查日志、未完成切换、登记表与卷内容，保留隔离目录供核对。停用时先 stop 再 disable 上述 path 与 timer，等待正在执行的任务结束。网关约每 30 秒重新扫描备份目录，宿主清理后的目录占用和容量提醒随下一次成功扫描刷新。在线备份执行期间，扫描在该轮结束后继续。管理台显示在线备份的下一次计划和预计回收量。宿主任务计划、离线校验、锁定与回退状态以宿主命令输出为准。

## 宿主维护健康检查

在标准 Linux 安装的宿主机上，从已核验的发行源码包运行检查，并传入同版发行镜像在本机的不可变引用。使用已有 Docker 与 systemd 查询权限的账号。命令输出组件、镜像和轮换三组结果。

```sh
python3 deploy/host-health.py --install-dir "$INSTALL_DIR" --image "$IMAGE_ID"
```

脚本按发行文件核对 Compose 模板、启动器、维护工具和备份保留工具的 SHA-256。自定义模板也会被报为 `missing_or_changed`，请按所用版本核对差异。四项通过后才调用安装目录的 Compose 启动器。镜像检查比较预期镜像、安装清单所选镜像与当前网关容器的镜像 ID，并核对网关的具名卷和运行状态。

轮换检查核对按本指南安装的三个 systemd 单元及其启用状态，使用 systemd 当前保留的服务退出状态和时间。两个触发器均停用时显示 `disabled`。已启用但尚未完成首轮、运行中、失败、单元变更或查询不可用时退出码非零。运行中可在该轮结束后复查。检查读取单元和 Docker 元数据，不启动任务、拉取镜像或打开卷里的数据库。

## 合成隔离恢复演练

在单独的验证机器上以普通用户运行。准备与待测发行版对应的可信本机 `codexone` 可执行文件。可使用适合本机架构的发行二进制，或按[贡献指南](../../CONTRIBUTING.md)构建。状态目录由当前用户所有，权限为 0700。

```sh
STATE_DIR="$HOME/.codexone-restore-drill"
mkdir -m 700 "$STATE_DIR"
python3 deploy/restore-drill.py --state-dir "$STATE_DIR" run --binary "$CODEXONE_BINARY"
python3 deploy/restore-drill.py --state-dir "$STATE_DIR" status
```

`run` 生成合成 Key、账号、主密钥文件、备份和空恢复目标。它验证正确密钥可读，缺少主密钥、使用错误主密钥、修改快照字节都被拒绝且不会创建恢复目标。有效副本须恢复到 `restored_unreconciled`，能重新打开并通过 SQLite 完整性检查，旧 Key 停用且账号需要重新授权。演练只运行离线命令，不读取真实备份或密钥，也不启动网关或使用 Docker。合成通过后，实际异地备份仍须单独验收。

正常完成、可处理的错误或中断都会清理本次在 `/tmp` 中生成的 `codexone-synthetic-drill-*` 目录。强制终止或掉电后可能留下合成目录。核对目录属于自己、对应演练已结束后再清理。状态目录只保留 `latest.json`。`status` 只读显示最近一次运行的状态、阶段和 Unix 秒时间。状态为 `interrupted` 表示结果尚未写完且演练已退出。

## 人工升级

在私有安装目录执行：

```sh
python3 compose-install.py stop
# 编辑 .env 为已核验的不可变镜像引用，保留原卷和 secrets
python3 compose-install.py run --rm gateway --check-config
# 仅当目标版本或源库要求显式迁移时执行下一行
# python3 compose-install.py run --rm gateway --migrate
python3 compose-install.py up -d
python3 compose-install.py ps
```

支持自动迁移的版本可在启动时将正常的 v0.26.15 账本从 v12 升到 v13。v0.26.16、v1—v11 来源，或需要启用增量回收的 v12，仍按发布说明执行显式迁移。支持 schema v18 的版本可自动升级符合条件的 v12—v17 数据库。迁移前自动生成的一致性数据库备份不能替代完整恢复 bundle。失败时保持停止并保留源库，不清卷、不覆盖主密钥。

支持 schema v19 的版本可自动迁移符合条件的 v12—v18 数据库。v19 增加可空的拒绝推理档位列并保留已有诊断。v18 及更旧二进制不能直接打开 v19。需要退回旧版本时，遵循下文的兼容备份恢复和账本核对流程。

## 回退

发布说明标明从 Swift 切换到 Rust 的版本。目标与源版本均已使用兼容的 v19 格式时，切换沿用原数据卷、备份卷和 secrets。升级前停服并校验完整备份，保留先前的不可变镜像引用。需要切回 Swift 时，使用经验证的原镜像。最后一个 Swift 正式版可查阅[归档源码](https://github.com/ximatai/codexone/tree/65624e4c45ee1f86560b7640abe42bec31a25f60)。在现有安装目录更换 `CODEXONE_IMAGE`，再运行 `--check-config` 并验证启动结果。

只有 schema、凭证信封、配置与 Key 策略均兼容并实际验证过的旧二进制才能使用原库回退。v12 及更旧二进制不能打开 v13，v13 及更旧二进制不能打开 v14，v14 及更旧二进制不能打开 v15，v15 及更旧二进制不能打开 v16，v16 及更旧二进制不能打开 v17，v17 及更旧二进制不能打开 v18。回退到 v0.26.15 时须保留新库责任证据，独立恢复升级前完整 bundle 并完成核对。

每日 Token 版本即使沿用 schema v11，写入的 Key 策略也与 v0.26.5 等旧五字段版本不兼容：旧版读取/认证这些 Key 会失败。不支持将写入 Token 策略后的原库直接回退；把 null 改为数值或模型改为清单不能解决字段缺失，`--migrate` 也不会降级策略。优先前向修复；必须使用旧版时，先保存并验证当前完整 bundle，再用与目标旧版兼容的升级前 bundle 恢复到全新空目录，保留当前库供核对。没有兼容 bundle 时保持停服。具体步骤和其他版本限制见[Key 回退前提](key-governance.md#兼容回退前提)。

恢复旧快照会丢失新区间的本地记录，但不会撤销上游已执行请求。应先保存新库 bundle，按维护态流程披露缺失区间并核对；不得恢复旧余额、自动退款或重放未知请求。不要运行 `down -v`。

v11 同时包含空闲配额窗口预热设置/屏障/审计。恢复后预热默认关闭，窗口屏障保留，未知生成不自动重发；回退保留对应账本证据。

## 业务日版本回退

以下仅描述此前业务日变更，不适用于有 schema 变化的回退。业务日本身没有 schema 迁移；普通 v11 账本可直接换回变更前版本，限额与统计恢复 UTC 日，历史 `business-day-*` 字符串不参与旧版按准入秒的日统计、不妨碍执行读取和结算。已用变更前二进制在合成库验证。

恢复记录例外：若在非 UTC 业务日恢复并核对，保存的冻结截止早于旧版要求的恢复日 UTC 日末，旧版会拒绝记录（实测 maintenance-status 校验失败），即使已经过了该截止也不会自动修复。需继续使用新版本处理恢复记录；不要修改数据库或伪造恢复时间来绕过。为遵守业务日冻结，本实现未额外延长至 UTC 日末。这是原库回退的语义限制，与 schema 无关。

## 相关文档

[主密钥](../operations/master-key-maintenance.md) · [快照维护](../operations/snapshot-maintenance.md) · [版本规则](../development/releasing.md)
