# CLI 0.179.0 验收

记录固定客户端和合成网关的本地验证结果。

- [x] 校验发布资产与实际客户端版本。
- [x] 运行固定 CLI 兼容矩阵和连续性场景，确认 HTTP SSE 终止和轮内连接复用。
- [x] 核对工具声明引用、压缩输入、流内失败、分派及结算。
- [x] 更新内置版本并验证发现与请求指纹契约。

## 2026-12-18 macOS arm64

[OpenAI 发布页](https://github.com/openai/codex/releases/tag/rust-v0.179.0)的 `codex-aarch64-apple-darwin.tar.gz` 与 [GitHub 发布元数据](https://api.github.com/repos/openai/codex/releases/tags/rust-v0.179.0)公布的 SHA-256 `284f2bc9c57035c21502ccbec64ffee0f3b10f869f84c639b2cfaf636c9bfb60` 一致。解包后核对 arm64 Mach-O 与 `codex-cli 0.179.0`。发布标签指向 `def35dcf1e9d26e96d542cbe87d9db15d088cb6b`。

使用 Rust 1.96.0 构建网关。在以下两脚本每次运行时都提供 `--binary <网关> --codex <官方 CLI> --expected-version 0.179.0`。版本更新前后均通过以下 31 项检查。

| 脚本 | 参数组合 | 项数 |
| --- | --- | --- |
| `verify_default_client.py` | `--require-lite`，运行默认矩阵 | 18 |
| `verify_default_client.py` | `--transport fallback --scenario tools --catalog explicit`，以及 `--transport session-fallback --scenario text --catalog default` | 2 |
| `verify_default_client.py` | `--scenario text --catalog explicit`，组合 `--transport http/native` 和 `--effort persistent/ultra` | 4 |
| `verify_default_client.py` | `--scenario spend` | 1 |
| `verify_default_client.py` | `--scenario tools --catalog default --require-lite --check-http-reuse`，分别用 `--transport http` 与 `--transport bridge` | 2 |
| `verify_client_continuity.py` | `--scenario` 分别用 `prewarm-drop`、`late-interrupt`、`incomplete-with-usage`、`incomplete-without-usage` | 4 |

`verify_lite.py`、`verify_codex_shapes.py`、`verify_response_finish.py --smoke` 均使用 `--binary <网关>` 通过。[Sub2API v0.2.30](https://github.com/Wei-Shaw/sub2api/releases/tag/v0.2.30) 的回归线索在此用带连字符的工具包本地 ID、同 ID 的未授权显式引用、压缩前后的独立输入、HTTP 200 内的失败终态复核。[codex-lb #1952](https://github.com/Soju06/codex-lb/pull/1952) 提示复核工具搜索的调用与结果配对。合成检查在 HTTP、桥接和原生 WebSocket 上核对配对 ID 和工具声明，并在 HTTP 入站的完整历史续轮再核对一次。账号拥有方不可用仍沿现有拒绝规则。Rust 的网关测试 27 项通过，覆盖实际发现查询与 User-Agent、指纹覆盖、账号绑定和停用。

`cargo test --manifest-path rust/gateway/Cargo.toml --locked` 通过。Node 26.13.0 下 `npm --prefix web run build` 通过，`npm --prefix web run test:e2e:chrome -- model-directory.spec.ts` 的 11 项合成浏览器检查通过。文档检查通过。

本轮未验收 Linux、Desktop、真实订阅、非回环代理或跨进程传输恢复。月费通过真实 CLI 的 App Server RPC 检查空账本下有、无参考预算的格式。

## 相关文档

[提案](proposal.md) · [协议跟踪](../../development/client-protocol-watch.md) · [构建与验证](../../development/verification.md)
