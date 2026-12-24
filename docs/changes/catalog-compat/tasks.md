# 模型目录兼容验收

以离线目录和合成上游验证。

- [x] 核对双格式、缺失及无效指令，验证未知成员保留。
- [x] 核对缺省输入能力与视觉授权边界。
- [x] 核对本地版本稳定性、权限变化、跨传输提示和上游隔离。
- [x] 检查兼容说明、代码格式、回归测试和回退条件。
- [x] 验证旧资料的异常模板不影响启动，新候选仍需通过有效指令校验。

## 合并前复盘

复现旧快照含有效旧指令和空白新模板时启动校验失败。修正后启动及普通模型列表正常，显式 Codex 目录按不完整资料返回 503。托管进程测试确认同样的候选显示为不完整，直接提交启用返回 400，目录修订未变化。另验证上游仅更换顶层 model_etag 不触发资料更新，嵌套字段变化仍可识别。

## 本地验证

macOS arm64、Rust 1.96.0。config、responses 和 gateway 三个 crate 的 `cargo test --locked` 共 59 项通过。运行 `scripts/verify_model_profiles_import.py`、`scripts/verify_protocol.py` 和 `scripts/verify_json_order.py`，覆盖独占写入、无效模板、不完整目录、跨入口输出及版本提示。托管进程验证发现仅有新模板的模型、启用、更新、受限 Key 的档位与版本差异。

分别读取 [0.180.0](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/models-manager/models.json) 和 [main 固定提交](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/models-manager/models.json) 的内置目录，两份各 15 个条目均可整批离线转换，并用临时私有快照通过网关 `--check-config`。未提交上游模型正文。

使用[已核对发行件散列的 CLI 0.180.0](../cli-180/tasks.md) 和 `verify_default_client.py` 的显式目录文本场景，在临时测试中改用仅含新模板的合成快照，在 model_catalog_url 前记录目录读取次数。HTTP、HTTP→WS、原生 WS 各跑三次独立 exec，确认合成模板进入 input。对照组每种传输读取三次目录。仅把首次 GET 的 ETag 改为过期值后，每种传输读取四次目录。两组均各执行三次生成，预热另计。原生 WS 观察端需保留 GET 的 ETag，缺失时会造成额外拉取。

未使用真实订阅、Desktop、外部反代或主线开发版二进制。单模型提示的兼容判断依据[开发版源码](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/models-manager/src/manager.rs#L902-L934)，网关只主动发送整表提示。

## 相关文档

[提案](proposal.md)
