import {
  Accordion,
  Alert,
  Button,
  Code,
  CopyButton,
  Group,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { localTime } from "../../shared/presentation";
import { defaults, fetchBreakdown } from "../usage/api";
import { clients } from "../usage/diagnosis";
import type { ManagedKey } from "./api";

type Props = {
  item: ManagedKey;
  models: string[];
  supportsWebsockets?: boolean;
};
export function KeyTools({ item, models, supportsWebsockets }: Props) {
  const masked = usePrivacyMask();
  const canConfigure =
    !masked &&
    item.enabled &&
    item.archivedAtUnixSeconds == null &&
    (item.expiresAtUnixSeconds == null ||
      item.expiresAtUnixSeconds > Date.now() / 1000);
  return (
    <Accordion keepMounted={false} variant="separated">
      <Accordion.Item value="clients">
        <Accordion.Control>最近使用与客户端分布</Accordion.Control>
        <Accordion.Panel>
          <RecentClients id={item.id} />
        </Accordion.Panel>
      </Accordion.Item>
      <Accordion.Item value="setup">
        <Accordion.Control disabled={!canConfigure}>
          客户端配置向导
        </Accordion.Control>
        <Accordion.Panel>
          {canConfigure && (
            <Setup
              item={item}
              models={models}
              supportsWebsockets={supportsWebsockets}
            />
          )}
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

function RecentClients({ id }: { id: string }) {
  const [filters] = useState(() => ({
    ...defaults(),
    key: id,
    range: "24h" as const,
  }));
  const { data, error, refetch } = useQuery({
    queryKey: ["usage", "key-clients", filters],
    queryFn: ({ signal }) => fetchBreakdown(filters, "client", signal),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const count = data?.reduce((sum, r) => sum + r.failed + r.cancelled, 0);
  return (
    <Stack gap="xs">
      <Text size="xs" c="dimmed">
        最近 24
        个完整小时内已准入的请求，不含进行中的这一小时。旧记录可能没有客户端标记。
      </Text>
      {error ? (
        <Alert color="orange">
          暂时无法读取统计。
          <Button variant="subtle" onClick={() => void refetch()}>
            重试
          </Button>
        </Alert>
      ) : !data ? (
        <Text size="sm">读取中…</Text>
      ) : !data.length ? (
        <Text size="sm">此区间没有请求。</Text>
      ) : (
        <>
          <Text size="sm">
            最近准入{" "}
            {localTime(Math.max(...data.map((r) => r.lastUnixSeconds)))} ·
            失败或取消 {count} 次
          </Text>
          <Table>
            <Table.Thead>
              <Table.Tr>
                {["客户端", "请求", "失败", "取消"].map((label) => (
                  <Table.Th key={label}>{label}</Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {data.map((row) => (
                <Table.Tr key={row.name ?? "unknown"}>
                  <Table.Td>
                    {row.name ? (clients[row.name] ?? "其他") : "未知"}
                  </Table.Td>
                  <Table.Td>{row.requests}</Table.Td>
                  <Table.Td>{row.failed}</Table.Td>
                  <Table.Td>{row.cancelled}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </>
      )}
      <Group gap={6}>
        <Button
          component={Link}
          size="compact-xs"
          variant="light"
          to={"/usage?view=faults&range=24h&key=" + encodeURIComponent(id)}
        >
          分析异常
        </Button>
        <Button
          component={Link}
          size="compact-xs"
          variant="subtle"
          to={"/usage?view=records&key=" + encodeURIComponent(id)}
        >
          查看请求记录
        </Button>
      </Group>
    </Stack>
  );
}

// The operator supplies a data-plane origin. Never infer it from the admin URL,
// fetch it, or accept a URL with a credential, query, fragment or arbitrary path.
export function configuration(
  origin: string,
  model: string | null,
  effort?: string | null,
  {
    cliUsage = false,
    supportsWebsockets = true,
  }: { cliUsage?: boolean; supportsWebsockets?: boolean } = {},
) {
  if (
    !model ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(model) ||
    !origin ||
    !/^https?:\/\/[A-Za-z0-9.:[\]\-]+(?:\/backend-api\/codex)?\/?$/i.test(
      origin,
    )
  )
    return null;
  if (effort && !/^[a-z]{1,32}$/.test(effort)) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !["/", "/backend-api/codex", "/backend-api/codex/"].includes(url.pathname)
  )
    return null;
  // Reject parser normalization of abbreviated, octal or integer IPv4 hosts.
  const host = url.hostname;
  const authority = origin.split("/")[2].toLowerCase();
  if (authority.replace(/:\d+$/, "") !== host) return null;
  if (
    url.protocol === "http:" &&
    !/^(localhost$|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[::1\]|\[f[cd][a-f0-9]{2}:[a-f0-9:]+\])$/.test(
      host,
    )
  )
    return null;
  return [
    "model = " + JSON.stringify(model),
    ...(effort ? ["model_reasoning_effort = " + JSON.stringify(effort)] : []),
    'model_provider = "codexone"',
    "",
    "[model_providers.codexone]",
    'name = "openai"',
    "base_url = " + JSON.stringify(url.origin + "/backend-api/codex"),
    ...(cliUsage &&
    (url.protocol === "https:" || /^(localhost$|127\.|\[::1\]$)/.test(host))
      ? ["usage_url = " + JSON.stringify(url.origin + "/v1/usage/me")]
      : []),
    'wire_api = "responses"',
    "supports_websockets = " + supportsWebsockets,
    'env_key = "CODEXONE_API_KEY"',
    "requires_openai_auth = false",
    'http_headers = { "x-openai-actor-authorization" = "codexone" }',
  ].join("\n");
}
function Setup({ item, models, supportsWebsockets }: Props) {
  const allowed = models.filter(
    (name) => !item.models || item.models.includes(name),
  );
  const [origin, setOrigin] = useState("");
  const [model, setModel] = useState<string | null>(allowed[0] ?? null);
  const [choice, setChoice] = useState<string | null>(null);
  const efforts = model ? item.reasoningEfforts?.[model] : undefined;
  const effort = efforts?.find((e) => e === choice) ?? efforts?.[0] ?? null;
  const snippet = configuration(
    origin,
    allowed.includes(model ?? "") ? model : null,
    effort,
    { cliUsage: !!item.cliUsage, supportsWebsockets },
  );
  if (!allowed.length)
    return (
      <Text size="sm">当前 Key 没有可用的对话模型，请核对模型目录和权限。</Text>
    );
  return (
    <Stack gap="sm">
      <Text size="sm">1. 输入数据服务地址。请勿填写管理地址或凭证。</Text>
      <TextInput
        label="数据服务地址"
        autoComplete="off"
        placeholder="https://gateway.example.invalid"
        value={origin}
        onChange={(e) => setOrigin(e.currentTarget.value)}
        error={
          origin && !snippet
            ? "请输入 HTTPS 数据地址，或受信任的本地 HTTP 地址。"
            : undefined
        }
      />
      {snippet && origin.toLowerCase().startsWith("http:") && (
        <Alert color="orange">
          HTTP 会明文传输 Key 和请求内容，仅限受信任的本地环境。
        </Alert>
      )}
      <Select
        label="2. 选择对话模型"
        data={allowed}
        allowDeselect={false}
        value={model}
        onChange={(v) => {
          setModel(v);
          setChoice(null);
        }}
      />
      {!!efforts?.length && (
        <Select
          label="推理档位"
          data={efforts}
          value={effort}
          onChange={setChoice}
          allowDeselect={false}
        />
      )}
      <Text size="sm">
        3. 将已保存的 Key 配置为客户端环境变量 <Code>CODEXONE_API_KEY</Code>
        。将以下片段合入 Codex 的 config.toml，已有同名配置请合并。
      </Text>
      {snippet && (
        <>
          <Code
            block
            style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
          >
            {snippet}
          </Code>
          {supportsWebsockets === false && (
            <Text size="xs" c="dimmed">
              当前网关只支持 HTTP，配置已关闭 WebSocket。
            </Text>
          )}
          {item.cliUsage && (
            <Text size="xs" c="dimmed">
              {snippet.includes("usage_url = ")
                ? "仅使用可信的数据入口。CLI 会用此 Key 查询同一地址的月度估算，配置后由网关提供用量信息。"
                : "已省略 usage_url。CLI 费用查询需要 HTTPS 或本机回环 HTTP 地址。"}
            </Text>
          )}
          <CopyButton value={snippet}>
            {({ copy, copied }) => (
              <Button variant="light" onClick={copy}>
                {copied ? "配置已复制" : "复制配置片段"}
              </Button>
            )}
          </CopyButton>
        </>
      )}
      <Text size="sm">
        4. 重启客户端并新建会话，发送一条测试消息后核对请求记录。配置片段不含
        Key。
      </Text>
    </Stack>
  );
}
