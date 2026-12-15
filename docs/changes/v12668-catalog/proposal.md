# Codex 自动发现兼容性诊断

管理台按 Key 检查实际发布的目录，显示序列化大小与目标客户端的自动发现上限、模型与 Key 的档位交集、实际默认值、资料来源及可确认的声明。测量使用数据面的目录构建与序列化路径。诊断读取本地配置和现有状态，输出受控元数据，不返回模型指令或原始资料。

数据接口、权限、资料内容和持久 schema 保持原样，回退仅移除诊断入口。规范见 [管理面](../../reference/specs/control-plane.md) 和 [P16](../../reference/specs/protocol.md#p16受控模型目录)。

使用合成数据验证序列化边界、Key 隔离、档位默认值、状态及模型页，并在可用时对官方 CLI 进行离线目录加载验证。


## 相关文档

[任务](tasks.md) · [官方 CLI 目录读取](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/model-provider/src/models_endpoint.rs) · [CLIProxyAPI #9091](https://github.com/router-for-me/CLIProxyAPI/pull/9091) · [CLIProxyAPI #9084](https://github.com/router-for-me/CLIProxyAPI/pull/9084)
