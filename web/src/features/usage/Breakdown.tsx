import {
  Button,
  Group,
  Progress,
  Select,
  Stack,
  Table,
  Text,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  accountName,
  type AccountName,
} from "../../shared/account-presentation";
import { ManagementError } from "../../shared/management";
import { PrivateName, usePrivacyMask } from "../../shared/privacy-mask";
import { localTime, money } from "../../shared/presentation";
import {
  fetchBreakdown,
  type BreakdownRow,
  type Dimension,
  type UsageFilters,
} from "./api";
import { clients, faults, suggestion, transports } from "./diagnosis";
import styles from "./usage.module.css";

const dimensions: Record<Dimension, string> = {
  model: "模型",
  client: "客户端",
  clientVersion: "客户端版本",
  transport: "传输方式",
  key: "Key",
  account: "账号",
  fault: "异常原因",
};
export function dimensionLabel(
  by: Dimension,
  value: string,
  accounts?: readonly AccountName[],
  keys?: Map<string, string>,
) {
  switch (by) {
    case "client":
      return clients[value] ?? "其他客户端";
    case "transport":
      return transports[value] ?? "其他传输";
    case "key":
      return <PrivateName>{keys?.get(value) ?? "未命名 Key"}</PrivateName>;
    case "account":
      return <PrivateName>{accountName(value, accounts)}</PrivateName>;
    case "fault":
      return faults[value] ?? "其他异常";
    default:
      return value;
  }
}

export function cacheShare(input?: string | null, cached?: string | null) {
  if (
    !input ||
    cached == null ||
    BigInt(input) === 0n ||
    BigInt(cached) > BigInt(input)
  )
    return "—";
  return (
    (
      Number((BigInt(cached) * 1000n + BigInt(input) / 2n) / BigInt(input)) / 10
    ).toFixed(1) + "%"
  );
}
export function tokenCount({ metrics: m, incomplete }: BreakdownRow) {
  if (m.inputTokens == null && m.outputTokens == null) return "—";
  return (
    (incomplete || m.inputTokens == null || m.outputTokens == null
      ? "≥ "
      : "") +
    (BigInt(m.inputTokens ?? 0) + BigInt(m.outputTokens ?? 0)).toLocaleString(
      "zh-CN",
    )
  );
}
export function Breakdown({
  filters,
  accounts,
  labels,
  onUnauthorized,
  onDrill,
  errors = false,
}: {
  filters: UsageFilters;
  accounts?: readonly AccountName[];
  labels: Map<string, string>;
  onUnauthorized: () => void;
  onDrill: (by: Dimension, name: string, onlyErrors: boolean) => void;
  errors?: boolean;
}) {
  const [by, setBy] = useState<Dimension>(errors ? "fault" : "model");
  const masked = usePrivacyMask();
  const scope = errors ? { ...filters, failedOnly: true } : filters;
  const { data, error, refetch } = useQuery({
    queryKey: ["usage", "breakdown", by, scope],
    queryFn: ({ signal }) => fetchBreakdown(scope, by, signal),
    gcTime: 0,
    retry: (attempt, err) =>
      attempt < 1 && err instanceof ManagementError && err.status === 429,
    retryDelay: 400,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (error instanceof ManagementError && error.status === 401)
      onUnauthorized();
  }, [error, onUnauthorized]);
  const max = Math.max(1, ...(data ?? []).map((item) => item.requests));
  const visible = errors
    ? ["fault", "account", "client", "transport", "model"]
    : ["model", "client", "clientVersion", "key", "account", "transport"];
  return (
    <Stack
      gap="sm"
      mt="lg"
      mb="lg"
      component="section"
      aria-label={errors ? "异常请求分布" : "用量分布"}
    >
      <Group justify="space-between">
        <Title order={3} size="h5">
          {errors ? "异常请求分布" : "用量分布"}
        </Title>
        <Select
          aria-label="选择分组方式"
          data={visible.map((value) => ({
            value,
            label: "按" + dimensions[value as Dimension],
          }))}
          allowDeselect={false}
          value={by}
          onChange={(v) => v && setBy(v as Dimension)}
          w={160}
          size="xs"
        />
      </Group>
      <Text size="xs" c="dimmed">
        {errors
          ? "仅统计准入后的失败与取消。准入前的拒绝可在请求记录中单独筛选。"
          : "按已准入请求数排列。缓存占比为缓存 Token 占输入 Token 的比例，缺少完整证据时不计算。"}{" "}
        选择分组可查看对应请求，超过 50 组时合并其余项。
      </Text>
      {error ? (
        <Group>
          <Text size="sm" role="alert">
            分组统计暂时不可用。
          </Text>
          <Button size="xs" variant="light" onClick={() => void refetch()}>
            重试分组统计
          </Button>
        </Group>
      ) : !data ? (
        <Text size="sm">正在统计分布…</Text>
      ) : !data.length ? (
        <Text size="sm">
          {errors
            ? "此范围内没有已记录的失败或取消。"
            : "此范围内没有已准入的请求。"}
        </Text>
      ) : (
        <Table.ScrollContainer minWidth={730}>
          <Table
            verticalSpacing="sm"
            highlightOnHover
            style={{ fontVariantNumeric: "tabular-nums" }}
          >
            <Table.Thead>
              <Table.Tr>
                {[
                  dimensions[by],
                  "请求数",
                  "失败",
                  "取消",
                  ...(errors
                    ? ["最近发生", by === "fault" ? "处理建议" : "记录缺测"]
                    : ["输入 + 输出", "缓存占比", "估算费用"]),
                ].map((label) => (
                  <Table.Th key={label}>{label}</Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {data.map((item) => {
                const name = item.name,
                  privateLabel = masked && (by === "account" || by === "key");
                const label = name
                  ? dimensionLabel(by, name, accounts, labels)
                  : item.other
                    ? "其余 " + item.groups + " 组"
                    : "未知";
                const missing = item.incomplete > 0;
                return (
                  <Table.Tr key={JSON.stringify([name, item.other])}>
                    <Table.Th
                      scope="row"
                      maw={240}
                      style={{ overflowWrap: "anywhere" }}
                    >
                      {name && !privateLabel ? (
                        <UnstyledButton
                          className={styles.rejectionGroup}
                          onClick={() => onDrill(by, name, errors)}
                        >
                          {label}
                        </UnstyledButton>
                      ) : (
                        label
                      )}
                    </Table.Th>
                    <Table.Td miw={110}>
                      {item.requests.toLocaleString("zh-CN")}
                      <Progress
                        mt={4}
                        size={4}
                        color={errors ? "orange" : "brand"}
                        value={(item.requests / max) * 100}
                        aria-label="相对请求数"
                      />
                    </Table.Td>
                    <Table.Td>{item.failed}</Table.Td>
                    <Table.Td>{item.cancelled}</Table.Td>
                    {errors ? (
                      <>
                        <Table.Td>{localTime(item.lastUnixSeconds)}</Table.Td>
                        <Table.Td maw={340}>
                          {by === "fault"
                            ? suggestion(name ?? "")
                            : item.incomplete}
                        </Table.Td>
                      </>
                    ) : (
                      <>
                        <Table.Td>{tokenCount(item)}</Table.Td>
                        <Table.Td>
                          {missing
                            ? "—"
                            : cacheShare(
                                item.metrics.inputTokens,
                                item.metrics.cachedTokens,
                              )}
                        </Table.Td>
                        <Table.Td>
                          {item.metrics.estimatedMicros != null &&
                          item.metrics.priceCompleteness === "partial"
                            ? "≥ "
                            : ""}
                          {money(item.metrics.estimatedMicros)}
                        </Table.Td>
                      </>
                    )}
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Stack>
  );
}
