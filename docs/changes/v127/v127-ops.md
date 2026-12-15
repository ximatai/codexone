# v1.27 宿主维护验收

此记录用于整合宿主组件检查、轮换诊断与隔离恢复演练。

- `deploy/host-health.py --install-dir DIR --image IMMUTABLE_IMAGE` 从经核验的源码附件检查已安装组件、镜像和 systemd。输出 JSON，可由本机运维读取。预期镜像不必和清单以同一种摘要形式表示，但两者和运行实例须解析到同一个镜像 ID。
- `deploy/restore-drill.py --state-dir DIR run --binary BINARY` 使用合成 fixture 运行离线命令，原子保存最近结果。`status` 只读查看，不依赖二进制、生产安装或 Docker。
- `python3 scripts/verify_upgrade.py` 在 macOS 本地通过 16 项。`python3 scripts/verify_host_operations.py --binary BINARY` 通过 5 项合成边界检查与本机构建的 Rust 1.96 网关演练。单独查询真实演练返回 `ok`，完成时间为 Unix 秒 `1797304763`，状态目录仅有 `latest.json`。
- Linux Docker 和 systemd 对接使用模拟边界验证，待在隔离 Linux 主机复验原生单元、运行镜像和发布制品。演练使用合成库，未验证实际异地副本、恢复后接单或生产切换。

## 相关文档

[预案](proposal.md) · [运行规范](../../reference/specs/operations.md) · [备份与升级指南](../../guide/backup-upgrade.md)
