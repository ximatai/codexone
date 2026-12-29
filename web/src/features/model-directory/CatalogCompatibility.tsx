import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Group,
  Paper,
  Select,
  Stack,
  Table,
  Text,
  Title,
} from "@mantine/core";
import { ManagementError } from "../../shared/management";
import { localTime } from "../../shared/presentation";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { fetchKeys } from "../key-management/api";
import type { Account } from "../account-management/api";
import { inspectCatalog, type Directory } from "./api";
import { ModelDiagnostics } from "./ModelDiagnostics";

const sourceLabels = {
  inline: "内联配置",
  inline_override: "内联覆盖",
  snapshot: "私有快照",
  discovery: "账号发现",
  missing: "缺少完整资料",
};
const versionSources = {
  built_in: "内置",
  configuration: "显式配置",
  snapshot: "私有快照",
};

function declaration(value: boolean | null) {
  return value === null ? "未知" : value ? "是" : "否";
}

export function CatalogCompatibility({
  directory,
  focus,
  accounts,
  csrf,
}: {
  focus?: { model?: string; keyId?: string; past?: string };
  directory: Directory;
  accounts: Account[];
  csrf: string;
}) {
  const { revision } = directory;
  const masked = usePrivacyMask();
  const [open, setOpen] = useState(!!focus);
  const [selected, setSelected] = useState<string | null>(focus?.keyId ?? null);
  const target = directory.active.find((m) => m.id === focus?.model);
  const keys = useQuery({
    queryKey: ["catalog-compatibility-keys"],
    queryFn: ({ signal }) => fetchKeys(signal),
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const options = keys.data ?? [];
  const key = options.find((item) => item.id === selected);
  const check = useQuery({
    queryKey: ["catalog-compatibility", key?.id, key?.revision, revision],
    queryFn: ({ signal }) =>
      inspectCatalog(selected ?? "", revision, csrf, signal),
    enabled: !!key && open,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const report = check.data?.status === "measured" ? check.data : null;
  return (
    <Paper withBorder p="md">
      <Stack>
        <Group justify="space-between">
          <Title order={2} size="h4">
            Key 能看到哪些模型？
          </Title>
          <Button
            variant="default"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? "收起诊断" : "检查可见模型"}
          </Button>
        </Group>
        {open && (
          <>
            {!masked && focus?.past && (
              <Alert>
                历史请求 · {focus.past}。下方按当前配置模拟新文本请求。
              </Alert>
            )}
            {!masked && focus?.model && (
              <Text size="sm">
                {focus.model} ·{" "}
                {target
                  ? "当前已启用"
                  : directory.retired.some((m) => m.id === focus.model)
                    ? "当前已停用，请先恢复模型"
                    : "当前目录中不存在"}
              </Text>
            )}
            {selected && keys.isSuccess && !key && (
              <Text c="orange">原 Key 已不在当前列表中。</Text>
            )}
            <Group align="end">
              <Select
                label="诊断 Key"
                placeholder={keys.isFetching ? "正在加载 Key" : "选择 Key"}
                searchable
                data={options.map((item, index) => ({
                  value: item.id,
                  label: masked
                    ? "Key " + (index + 1)
                    : item.displayName || item.id,
                }))}
                value={selected}
                onChange={setSelected}
              />
              <Button
                variant="default"
                loading={check.isFetching}
                disabled={!key}
                onClick={() => void check.refetch()}
              >
                重新检查
              </Button>
            </Group>
            {keys.isError && (
              <Alert color="red">
                无法读取 Key。{" "}
                <Button variant="subtle" onClick={() => void keys.refetch()}>
                  重试
                </Button>
              </Alert>
            )}
            {keys.isSuccess && options.length === 0 && (
              <Text size="sm">暂无可选 Key。</Text>
            )}
            {check.isError && (
              <Alert color="red">
                {check.error instanceof ManagementError &&
                check.error.status === 409
                  ? "模型目录已更新，请刷新页面后重新检查。"
                  : "无法检查该 Key 的目录。"}
              </Alert>
            )}
            {check.data?.status === "key_unavailable" && (
              <Alert color="orange">该 Key 已停用、过期或不可用。</Alert>
            )}
            {report && !check.isFetching && !check.isError && (
              <>
                {report.catalogBytes === null ? (
                  <Alert color="orange">
                    至少一个可见模型缺少完整资料，Codex 目录请求会返回 503。
                  </Alert>
                ) : (
                  <Text size="sm" role="status">
                    目录 {report.catalogBytes.toLocaleString()} 字节 ·
                    自动发现上限 {report.automaticLimitBytes.toLocaleString()}{" "}
                    字节（1 MiB）
                  </Text>
                )}
                {report.sizeStatus === "over_limit" && (
                  <Alert color="red">
                    目录超过自动发现上限。可缩小此 Key
                    的模型范围，再检查实际大小。Codex 0.178.0 的显式目录 URL
                    不受此项上限约束。
                  </Alert>
                )}
                {report.sizeStatus === "near_limit" && (
                  <Alert color="orange">目录已接近自动发现上限。</Alert>
                )}
                <Text size="sm">
                  账号发现 {report.discoveryVersion}（
                  {versionSources[report.discoveryVersionSource]}） · 数据面回退{" "}
                  {report.dataFallbackVersion}（
                  {versionSources[report.dataFallbackVersionSource]}） · Key
                  Fast {report.fastRequested ? "开启" : "关闭"}
                </Text>
                <Text size="sm" role="status">
                  协议诊断 {report.protocol.clientVersion} · 上游{" "}
                  {report.protocol.upstreamTransport === "websocket"
                    ? "WebSocket"
                    : "HTTP"}{" "}
                  · Responses HTTP {report.protocol.responses.http ? "✓" : "—"}{" "}
                  / SSE {report.protocol.responses.sse ? "✓" : "—"} / 下游 WS{" "}
                  {report.protocol.responses.websocket ? "✓" : "—"} · 续接{" "}
                  {report.protocol.continuation.previousResponseId &&
                  report.protocol.continuation.incrementalTools
                    ? "✓"
                    : "—"}{" "}
                  · 压缩{" "}
                  {report.protocol.compaction.streamingV2 &&
                  report.protocol.compaction.compactEndpoint
                    ? "✓"
                    : "—"}{" "}
                  · 预热{" "}
                  {report.protocol.compaction.websocketPrewarm ? "✓" : "—"}
                </Text>
                <Text size="sm" c="dimmed">
                  档位更新指
                  configuration_update。账号可用性见下方，实际服务档位以请求记录为准。
                </Text>
                {!masked &&
                  key &&
                  (!focus?.model || target) &&
                  directory.active.length > 0 && (
                    <ModelDiagnostics
                      key={[key.id, report.keyRevision, revision].join("/")}
                      initialModel={target?.id}
                      autoRun={!!focus}
                      keyId={key.id}
                      csrf={csrf}
                      directory={directory}
                      accounts={accounts}
                      report={report}
                    />
                  )}
                {report.models.length === 0 ? (
                  <Alert color="orange">
                    此 Key 的目录没有可见的对话模型。
                  </Alert>
                ) : (
                  <Table.ScrollContainer minWidth={720}>
                    <Table>
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>目录模型</Table.Th>
                          <Table.Th>资料来源</Table.Th>
                          <Table.Th>可用档位与默认值</Table.Th>
                          <Table.Th>档位更新</Table.Th>
                          <Table.Th>Fast 声明</Table.Th>
                          <Table.Th>API / 选择器</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {report.models.map((model) => (
                          <Table.Tr key={model.id}>
                            <Table.Th scope="row">{model.id}</Table.Th>
                            <Table.Td>
                              {sourceLabels[model.profileSource]}
                              {model.snapshot && (
                                <Text size="xs" c="dimmed">
                                  {model.snapshot.stale ? "已陈旧" : "近期"} ·{" "}
                                  {model.snapshot.source}{" "}
                                  {model.snapshot.revision} ·{" "}
                                  {localTime(model.snapshot.capturedAt)} ·{" "}
                                  {model.snapshot.clientVersions.join(", ")}
                                </Text>
                              )}
                            </Table.Td>
                            <Table.Td>
                              {model.reasoningEfforts.join("、") || "未声明"}
                              <Text
                                size="xs"
                                c={
                                  model.defaultValid === false
                                    ? "red"
                                    : "dimmed"
                                }
                              >
                                默认 {model.defaultEffort ?? "未知"}
                                {model.defaultValid === false
                                  ? "（不在可用范围内）"
                                  : ""}
                              </Text>
                            </Table.Td>
                            <Table.Td>
                              {declaration(model.effortUpdates)}
                            </Table.Td>
                            <Table.Td>
                              {declaration(model.fastAdvertised)}
                            </Table.Td>
                            <Table.Td>
                              {declaration(model.supportedInApi)} /{" "}
                              {declaration(model.pickerVisible)}
                            </Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                )}
              </>
            )}
          </>
        )}
      </Stack>
    </Paper>
  );
}
