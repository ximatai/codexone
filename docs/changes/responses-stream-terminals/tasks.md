# Responses 流终态任务

跟踪终态分类、证据保留和合成网关验证。

- [x] 共享嵌套提供者错误分类，接入 HTTP SSE、原生 WS、HTTP→WS 桥接结算。
- [x] 保留 `interrupted` 原因和终态，核对账号健康、用量、归属及派发次数。
- [x] 运行协议和合成网关回归，记录平台及结果。
- [x] 验证精确基线与候选版切换回退后可继续使用同一份 v19 账本。
- [ ] 主聊天统一同步协议规范。

## 本机验证

macOS arm64、Rust 1.96.0、Node.js 26.13.0。网关脚本各自使用回环端口、独立临时 SQLite 和合成身份。

- `cargo test --locked --manifest-path rust/responses/Cargo.toml --target-dir rust/gateway/target` 通过 23 项。
- `cargo test --locked --manifest-path rust/gateway/Cargo.toml --bin codexone` 通过 29 项，同一源码的 `cargo build --locked --manifest-path rust/gateway/Cargo.toml --bin codexone` 通过。
- `cargo test --locked --manifest-path rust/execution/Cargo.toml --target-dir rust/gateway/target --test lifecycle` 通过 24 项，包含输出后保留额度诊断且账号池未进入冷却的核对。
- `verify_protocol.py`、`verify_websocket.py`、`verify_upstream_events.py` 均以 `--binary rust/gateway/target/debug/codexone` 通过。核对终态、账本、同一原生 WS 上游连接及无重放。
- 前端类型检查、两处改动的 Prettier 检查及 Vitest 286 项通过。文档链接与后端分片索引检查通过。

## 同卷回退复审

从精确基线 `05d6815e38b04867f09cc20a98c86b38a6bc99fd` 的 Git 归档以原锁文件构建旧网关。在同一临时 v19 SQLite 文件上依次启动基线、候选、基线、候选。两版均读取同一 inode 并能继续处理请求，七次合成请求各派发一次，完整性检查返回 `ok`。基线读侧将中断记录显示为 `unspecified`，候选版对带有新布尔字段的记录显示 `interrupted`，并保留旧记录的 `unspecified`。基线的 `ledger::snapshot` 和 `Outcome::validate` 对该完整数据库中的七笔记录全部通过。

修正后重新运行 Responses 23 项、Gateway 29 项、Execution 单元与 lifecycle 共 26 项、Usage v19 22 项，以及 HTTP SSE 和原生 WS/桥接脚本。协议脚本同时核对旧版兼容原因值、新布尔字段和原样线终态。

Linux 发布构建和真实订阅、客户端验收待主聊天按发布范围安排。

## 相关文档

[提案](proposal.md)
