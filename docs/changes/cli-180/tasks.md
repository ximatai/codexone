# CLI 0.180.0 验收

记录固定版本客户端、回环合成上游和真实网关的验收结果。

- [x] 校验官方 CLI 发行件和固定版本。
- [x] 验证跨轮长输入触发轮前压缩 v2，覆盖三种传输。
- [x] 核对状态查询、exec 参数和既有门禁。
- [x] 在隔离 Linux amd64 环境补跑代表用例。
- [x] 完成资格验证后更新内置版本并复核发现与请求指纹。

## 2026-12-23 资格验证

[发行资产](https://api.github.com/repos/openai/codex/releases/tags/rust-v0.180.0)的 SHA-256 与实际下载一致。标签剥离后为 `cc8ab2ea5654c15673ca3095fee461c88429a0c3`。解包后分别核对 arm64 Mach-O、amd64 ELF 及版本输出 `codex-cli 0.180.0`。

| 资产 | SHA-256 |
| --- | --- |
| `codex-aarch64-apple-darwin.zst` | `502c4b0d250e12265e8dd2b20992d7197d8466dbf491964c6e9234165ad07a4e` |
| `codex-x86_64-unknown-linux-musl.zst` | `f23628aea0d7a2f5c42e74dcd844cb3694fc950871a4eefcae456fb91889892d` |

macOS arm64 用 Rust 1.96.0 从基线 `05d6815e38b04867f09cc20a98c86b38a6bc99fd` 构建网关。Linux amd64 容器禁用外部网络，使用[同一基线的 Verify 制品](https://github.com/ximatai/codexone/actions/runs/51270729698)，下载 ZIP 的 SHA-256 为 `1abc42ad22719ba6982541bd5d63ea49fdc9c55a115476939738e23f8bf5e18f`，与 GitHub 元数据一致。

两脚本均传入 `--binary <网关> --codex <官方 CLI> --expected-version 0.180.0`。macOS 通过全部 38 项，Linux amd64 通过标记为「两平台」的 11 项。

| 入口与附加参数 | 范围 | 项数 |
| --- | --- | --- |
| `verify_default_client.py --catalog default --scenario pre-turn-compact`，分别指定 `--transport http`、`bridge`、`native` | 两平台 | 3 |
| `verify_default_client.py --catalog default --scenario exec-flags`，分别指定同样三种传输 | 两平台 | 3 |
| `verify_default_client.py --scenario spend` 和 `--scenario status` | 两平台 | 2 |
| `verify_default_client.py --catalog default --scenario tools --require-lite --check-http-reuse`，分别指定 HTTP、桥接 | 两平台 | 2 |
| `verify_default_client.py --transport session-fallback --scenario text --catalog default` | 两平台 | 1 |
| `verify_default_client.py --require-lite` 默认矩阵 | macOS | 18 |
| `verify_default_client.py --transport fallback --scenario tools --catalog explicit` | macOS | 1 |
| `verify_default_client.py --scenario text --catalog explicit`，组合 HTTP、原生 WebSocket 与 `--effort persistent`、`ultra` | macOS | 4 |
| `verify_client_continuity.py --scenario`，分别指定 `prewarm-drop`、`late-interrupt`、`incomplete-with-usage`、`incomplete-without-usage` | macOS | 4 |

轮前压缩用例首轮记录 1,500 token，压缩阈值为 2,000。下一轮长输入仅在压缩后生成中出现一次。HTTP 入站两条路径在压缩时发送完整历史，原生 WebSocket 可引用上一轮完整回复。压缩后的生成携带本次压缩对象并开启新的引用边界，压缩对象及各次结算归于同一合成身份。Linux HTTP 的短输入对照在相同阈值下完成两轮且无压缩。

`status` 使用 `threadId` 指定与默认 provider 不同的已加载线程，按线程 provider 读取空账本的有预算和无预算月度费用，两种配置均无模型派发或准入。两平台的 `verify_lite.py`、`verify_codex_shapes.py` 与 `verify_response_finish.py --smoke` 也通过。

Linux amd64 验收在 macOS Docker 的 x86-64 兼容环境进行。扩展显式目录矩阵中的 `exec_command` 需要 Bubblewrap；加入同版官方发行件后，容器仍拒绝创建所需命名空间。macOS 的显式目录工具往返和压缩已通过。实际终端 UI、Desktop、真实订阅、非回环代理及多账号故障切换需另行验收。

## 内置版本更新后

macOS arm64 上 `cargo test --locked --manifest-path rust/gateway/Cargo.toml` 通过 29 项，覆盖候选模型发现的查询参数和 User-Agent、请求指纹显式覆盖、可信快照版本优先级和原生客户端标识。

重新构建后复跑上表的 38 项，并在三种传输分别用 `--catalog explicit` 补验 `pre-turn-compact` 和 `exec-flags`，共通过 44 项。显式目录的合成 profile 声明不支持 verbosity，客户端在该 profile 上省略 `text.verbosity`，其余三个参数仍发送。

Node 26.13.0 下 `npm --prefix web run build` 和 `npm --prefix web run test:e2e:chrome -- model-directory.spec.ts` 通过，后者共 11 项。`python3 scripts/check_docs.py` 与 `git diff --check` 通过。

## 与 Responses 修复整合后

在 macOS arm64 以 Rust 1.96.0 重建含 SSE 空白心跳和流内终态修复的候选网关，复跑同一套 44 项 CLI 检查。协议、WebSocket、上游事件、Lite 与 HTTP 收尾检查通过。使用 `05d6815e` 旧网关与整合候选交替打开同一合成 schema v19 账本，核对七次派发的用量、旧版执行快照读取和新版中断原因。前端通过 286 项 Vitest 用例和模型目录、用量页面的 12 项 Chrome 检查。

此前的 Linux amd64 代表用例运行于基线网关。整合候选的 Linux 正式构建和 CI 验收尚待发布流程完成。

## 相关文档

[提案](proposal.md) · [兼容范围](../../reference/compatibility.md) · [构建与验证](../../development/verification.md)
