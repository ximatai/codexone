# 备份保留验收

使用合成备份目录核对边界。

- [x] 最近三份、额外保护回退、手工锁与显式删除。
- [x] 损坏、未完成切换与占用时拒绝清理。
- [x] 合成副本的定时任务命令逻辑和重复执行核对。
- [x] macOS 运行 `python3 scripts/verify_upgrade.py`（15 个测试）和 `python3 scripts/verify_installation.py`（静态与初始化阶段）。
- [x] Node 24 运行维护页面定向测试（5 个测试）与类型检查。
- [x] 2026-12-15 [Linux 安装演练](https://github.com/ximatai/codexone/actions/runs/49442872587/job/152198847974)通过。隔离候选镜像验证真实离线备份、Docker 卷身份、systemd 路径和定时触发及回退保护。
- [x] 主聊天复审通过 15 项升级脚本测试、7 项 maintenance 测试和 gateway cargo check。
- [x] 维护页显示手工备份永久保留和删除条件，可分别复制宿主命令模板。页面测试等待管理员会话加载，核对完整 ID 确认、无写请求和隐私模式禁用复制。修正后复验通过。

## 相关文档

[提案](proposal.md)
