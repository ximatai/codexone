# 版本与发版规则

定义公开版本、自动发版、产物检查和首次发布的维护者操作。

## 版本与标签

公开版本采用 `<主版本>.<两位年份>.<序号>`。发布工具接受主版本 0 和 1，首个公开版本为 `v0.26.1`（2026-11-01），Rust 默认切换计划随 `v1.26.55` 发布。序号从 1 起在对应年份递增，不带前导零。预发布追加 `-rc.N`，rc 序号同样从 1 起。

每个版本的 CHANGELOG 段落必须以非空“升级注意”开头，说明 schema、配置、客户端兼容性、备份与迁移要求，不能从版本号推断无损升级或回退。Release 正文取该版本段落（不含版本标题），顶部保留“升级注意”，末尾追加镜像 digest、拉取及来源证明核验命令。

发布渠道为 GHCR `ghcr.io/ximatai/codexone`，仅支持 Linux amd64。每次只推精确版本（如 `0.26.1` 或 `0.26.2-rc.1`），正式版另更新 `latest`；预发布不动 `latest`，不提供 `0.26` 浮动标签。安装使用 digest 或本地不可变 image ID，不能以 `latest` 作为可追溯部署记录。

## 维护者发版步骤

1. 在待合并变更中核对版本、锁文件、兼容性与升级注意，将 CHANGELOG 对应标题的“未发布”替换为发布日期，例如 `## 0.26.1（2026-11-01）`；预发布须有独立的 `0.26.2-rc.1` 段落。扫描分发材料中的凭证和私人数据。
2. 合并到 `main`，确认常规 Verify 和受影响范围的验收通过。通常直接走下述 tag 发布步骤；需要提前验证发布产物或发布链路时，可选择 dry-run。
3. 在 `main` 历史上的选定提交创建并推送标签，例如 `git tag -a v0.26.1 -m 'Release v0.26.1'`、`git push origin v0.26.1`。不要改写已有发布标签。标签工作流拒绝非法格式、非 main 历史的提交、缺失/重复版本段落或仍标为未发布的标题。
4. 观察 Release 工作流：build job 使用默认 Rust 后端构建优化二进制和携带 SOURCE_REVISION/VERSION 的 runtime；四分片验证候选镜像的二进制，同时独立执行本地真实 TLS 反代及实际 Compose 安装。安装检查另在隔离的 Linux 运行器上验证候选镜像的离线备份、备份卷身份、systemd 路径和定时触发及回退保护。最终 verify gate 要求全部成功，核对原始镜像归档 hash 后转交同一镜像，发布 job 登录 GHCR、推送并生成来源证明，最后独立 job 创建 GitHub Release。相同标签串行且不取消在途发布。
5. **维护者首次发布后须在 GHCR 包设置中确认可见性为 Public，并确认关联 `ximatai/codexone` 仓库。** 镜像带 source 标签，但不能由工作流定义推断包可见性或现有包权限；若历史包不允许 GITHUB_TOKEN 写入，须先在包设置授予仓库 Actions 访问。组织设置默认可能禁止公开包，须先由组织管理员在 Packages 设置中允许 Public。检查未登录客户端能拉取精确版本。
6. 核验附件、镜像和来源证明，再更新 STATUS 的实际可用状态。GitHub Private vulnerability reporting、fork PR 首次贡献者审批及 Actions/包权限设置仍须维护者核对。

只有当某个精确的来源正式版已验证可以直接升级并使用同一份账本安全回退，且模板、密钥、配置都无须人工调整时，才在该目标版本的 `### 升级注意` 下面独占一行加入 `<!-- auto-upgrade-from: 1.26.74 -->`，版本号填写实际验证过的来源。首次需要更新宿主脚本或网关没有原子空闲暂停时，仍走手动升级。自动升级工具从镜像来源证明绑定的提交读取该声明，缺失声明或来源不匹配会跳过。标注前使用实际来源镜像验证备份、升级及同库回退，不用合成旧库代替。

在写入声明前，先为候选版准备独立的 CHANGELOG 段落。用 Release 的手动运行入口选择含候选工作流的分支，令 `ref` 指向待验提交，`test_upgrade_from` 填写来源正式版号（不带 v）。预演仅增加验证，不赋予宿主自动升级权限。核对 installation 的日志中确有来源镜像摘要、切换与回退成功记录。还需复核实际配置、密钥、数据格式和客户端行为能否向后兼容。涉及新持久化字段时，应另测新版写入的数据能否由旧程序读取。

正式标签忽略预演输入。自动升级声明只允许在对应版本的升级注意中出现一次，来源必须是较早的正式版。安装任务核验来源证明并按摘要拉取，使用本次构建的候选镜像，在隔离的 Compose 项目中检查离线备份、升级、同卷回退、合成 Key 保留和启动故障恢复。失败会阻止发布。没有声明时保留显式升级流程。

## Dry-run

日常开发和 PR 按影响范围验证。涉及镜像的局部改动，优先验证受影响的镜像行为。发布工作流或制品交接有实质改动，或需要在打 tag 前取得专项升级和回退证据时，再选择完整 dry-run。正式 tag 的 Release 工作流在推送镜像前执行完整验证。

在 Actions → Release → Run workflow 中选择包含该工作流的分支，输入 `ref`（默认 `main`，可为分支、提交或标签）。手动运行始终只构建、执行全部上述验证并上传产物，不登录 registry、不推送镜像、不生成远端来源证明、不创建 Release。可关闭 `build_cache` 来测量冷构建；保持开启后重复同一 ref 测量热缓存。构建并发、缓存范围和待测耗时见[验证约定](verification.md)。未发布 CHANGELOG 标题在 dry-run 中允许；分支/提交使用 CHANGELOG 首个版本，标签仍须格式合法且在 main 历史上。

默认安装检查使用当前候选镜像和合成旧库，覆盖旧库拒绝、备份迁移、持久化和重启。变更负责人需要验证实际旧镜像的兼容性或回退时，可在 Linux 上为安装脚本提供对应的旧镜像。命令见[安装与升级指南](../guide/linux-installation.md)。

本地政策检查不需要 Docker 或网络：

```sh
python3 scripts/test_prepare_release.py
python3 scripts/test_check_ci.py
python3 scripts/check_ci.py
python3 scripts/prepare_release.py --dry-run --output-dir artifacts/release-policy
python3 scripts/check_docs.py
```

## 产物与核验

build 先上传保留 1 天的 `candidate-release-files`、`candidate-linux-amd64-image` 和 `optimized-backend-binaries`；验证与传输均以 build 解析的 revision 和归档 hash 固定。四分片、TLS、安装及容量检查全部成功后，verify gate 再校验镜像归档并上传 `verified-release-files` 与 `verified-linux-amd64-image`，保留 7 天；后者包含可用 `docker load --input codexone-linux-amd64.tar.gz` 导入的镜像。tag 发布成功后上传 `published-release-files`，保留 30 天，并把以下文件附到 Release：

- 带版本前缀的源码归档、镜像内二进制的 SHA-256（随镜像交付）、实际镜像 `/opt/codexone/licenses` 和项目 LICENSE/清单打包的 `licenses.tar.gz`。
- `image-id.txt`、`image-digest.txt`、`source-revision.txt`、`binary-sha256.txt`、`release.json` 与 `release-notes.md`。
- `SHA256SUMS` 覆盖上述文件及 `image-archive-sha256.txt`，后者核对工作流单独保存的镜像归档。Release 不附巨型 Docker 镜像归档；`sha256sum --check SHA256SUMS` 只需 Release 的全部附件。

Dry-run 的 `image-digest.txt` 明确记录未发布和本地 image ID；它不是 registry manifest digest。正式发布后替换为推送结果的 digest，再重新计算校验和。验证后二进制摘要须与四分片/TLS 所用候选镜像二进制一致；镜像归档在跨 job 转交时校验，加载后核对 image ID，按 digest 从 registry 拉回后再次核对同一 ID。不重新构建发布镜像。

```sh
# 在下载全部 Release 附件的目录执行
sha256sum --check SHA256SUMS
# 将版本替换为要核验的精确版本；不使用 latest 作为记录
ver=0.26.1
gh attestation verify "oci://ghcr.io/ximatai/codexone:$ver" -R ximatai/codexone
docker pull "ghcr.io/ximatai/codexone@$(cat image-digest.txt)"
# 二进制只在镜像内，取出后核对
cid="$(docker create "ghcr.io/ximatai/codexone@$(cat image-digest.txt)")"
docker cp "$cid:/usr/local/bin/codexone" codexone-linux-amd64 && docker rm "$cid"
sha256sum --check binary-sha256.txt
```

按 digest 拉取时 Docker 会校验内容。`image-id.txt` 是镜像配置 digest，与 `docker image inspect --format '{{.Id}}'` 的对应关系取决于本机镜像存储：传统存储下相同，containerd 镜像存储下 `Id` 显示 registry digest。

来源证明绑定 registry digest、源码与工作流身份（`gh attestation verify oci://ghcr.io/ximatai/codexone:<ver> -R ximatai/codexone`）；SHA256SUMS 用于完整性，不能独立证明来源。下载附件仍须来自受信 Release。镜像有来源证明不表示真实订阅、Desktop、弱服务器容量或部署环境已验收。

发布权限按 job 隔离：验证只有 contents read；镜像发布只有 contents read、packages write、id-token write、attestations write；创建 Release 的 job 才有 contents write。推送、证明、latest 更新或建 Release 失败可能留下部分远端产物；先检查失败日志和已发布 digest，再重跑失败 job。已有 Release 时 `gh release create` 会拒绝，不自动覆盖附件或改写标签。不同版本并行完成时 latest 指向最后成功执行更新的正式版，维护者应顺序发布正式版。

发布前须核验[第三方许可](../../THIRD_PARTY_NOTICES.md)，保留实际后端、npm、系统库的 LICENSE/NOTICE/COPYING；独立二进制或 SPA 分发也须附适用许可。前端包版本仍是内部开发占位值，不表示已有公开版本。仅实际发布成功才更新公开可用状态。

## 相关文档

[CHANGELOG](../../CHANGELOG.md) · [构建验证](verification.md) · [安装升级](../guide/backup-upgrade.md) · [安全政策](../../SECURITY.md)

## 混合容量候选检查

Release 的 capacity 分片复用已校验的候选镜像，分别限制合成刺激 512 MiB、网关 768 MiB，保存白名单资源/责任报告。独立的慢查看器检查使用同一候选 Rust 网关，验证慢端回收后健康查看器和 HTTP 仍可服务。混合容量检查覆盖大输入、大结果、慢消费者、断连与三轮恢复；操作系统线程数来自进程采样。共享租约与队列回稳由恢复后的请求行为验证。详细边界及本机/原生 Linux 证据见[协议验证](../changes/protocol-alignment/verification.md)。新增检查失败时不得绕过发布汇合门禁。
