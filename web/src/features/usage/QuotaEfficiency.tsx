import {
  Badge,
  Button,
  Group,
  Paper,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Text,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { accountName } from "../../shared/account-presentation";
import { businessTime } from "../../shared/business-day";
import { ManagementError, request } from "../../shared/management";
import { z } from "../../shared/schema";
import { useManagementSession } from "../../shared/session";
import { fetchAccounts } from "../account-management/api";
import { quotaWindowLabel } from "../account-management/quota";
import { UsageDisclosure } from "./UsageDisclosure";

const reasons = {
  stale: "没有新鲜的额度快照。请先在订阅账号页刷新额度，再重试。",
  no_window: "当前账号没有可比较的额度窗口。",
  short_cycle: "额度已经重置或周期过短，请缩短时段或等待新快照。",
  coverage: "需要两个连续时段的快照。相邻样本间隔不能超过 15 分钟。",
  reset: "期间额度重置或回升，无法直接比较。",
  low_signal:
    "额度变化太小。每段至少下降两次、合计 1 个百分点，可尝试更长时段。",
  usage_gap: "用量存在归档、媒体或未计价记录，无法可靠比较。",
  no_activity: "至少一个时段没有可计价的文本费用。",
  mixed_models: "两个时段的模型不同或混用了多个模型，暂不比较。",
};
const timestamp = z.number().int().positive().max(1e12);
const interval = z
  .object({
    start: timestamp,
    end: timestamp,
    dropPoints: z.number().min(1).max(100),
    apiPicos: z.string().regex(/^[1-9]\d{0,38}$/),
    requests: z.number().int().min(1).max(100000),
    estimatedTier: z.number().int().nonnegative(),
    estimatedWrites: z.number().int().nonnegative(),
  })
  .refine(
    (v) =>
      v.start < v.end &&
      v.estimatedTier <= v.requests &&
      v.estimatedWrites <= v.requests,
  );
const ready = z
  .object({
    state: z.literal("ready"),
    durationSeconds: z.number().int().positive().max(31536000),
    resetAt: timestamp,
    model: z.string().min(1).max(128),
    previous: interval,
    current: interval,
  })
  .refine(
    (v) => v.previous.end === v.current.start && v.current.end < v.resetAt,
  );
const response = z.union([
  ready,
  z.object({
    state: z.enum([
      "stale",
      "no_window",
      "short_cycle",
      "coverage",
      "reset",
      "low_signal",
      "usage_gap",
      "no_activity",
      "mixed_models",
    ]),
  }),
]);
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
function Figures({
  data,
  offset,
}: {
  data: z.infer<typeof ready>;
  offset: number;
}) {
  const rows = [data.previous, data.current].map((v) => ({
    ...v,
    api: Number(v.apiPicos) / 1e12,
    unit: Number(v.apiPicos) / 1e12 / v.dropPoints,
  }));
  const change = (rows[1].unit / rows[0].unit - 1) * 100;
  return (
    <Stack gap="xs">
      <Group justify="space-between" gap="xs">
        <Text size="sm" fw={600}>
          {quotaWindowLabel(data.durationSeconds, "当前额度")} · {data.model}
        </Text>
        <Badge
          size="lg"
          variant="light"
          color={
            Math.abs(change) < 0.05 ? "gray" : change > 0 ? "teal" : "orange"
          }
        >
          每 1% 对应价值{" "}
          {Math.abs(change) < 0.05
            ? "持平"
            : (change > 0 ? "+" : "") + change.toFixed(1) + "%"}
        </Badge>
      </Group>
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        {rows.map((row, i) => (
          <Paper withBorder p="sm" radius="md" key={row.start}>
            <Text size="xs" c="dimmed">
              {i ? "最近时段" : "此前时段"} ·{" "}
              {businessTime(row.start, offset).slice(0, 16)} 至{" "}
              {businessTime(row.end, offset).slice(0, 16)}
            </Text>
            <Text fw={650} size="xl">
              {dollars.format(row.unit)} / 1%
            </Text>
            <Text size="sm">
              API 等值 {dollars.format(row.api)} · 额度下降{" "}
              {Number(row.dropPoints.toFixed(3))} 个百分点
            </Text>
            <Text size="xs" c="dimmed">
              {row.requests.toLocaleString()} 条请求 · 按业务时区
            </Text>
          </Paper>
        ))}
      </SimpleGrid>
      {rows.some((r) => r.estimatedTier || r.estimatedWrites) && (
        <Text size="xs" c="orange">
          部分记录缺少服务档位或缓存写入证据，分别按标准价或普通输入估算。
        </Text>
      )}
      <Text size="xs" c="dimmed">
        比较同一账号每消耗 1% 额度对应的 API
        等值费用。网关外使用、长请求跨时段、上游采样延迟和缓存差异都会影响结果，不能据此判断官方调价。
      </Text>
    </Stack>
  );
}
const queryPolicy = {
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  gcTime: 0,
} as const;
function Comparison({ offset }: { offset: number }) {
  const owner = useManagementSession();
  const [selected, setSelected] = useState<string | null>(null);
  const [hours, setHours] = useState("1");
  const accounts = useQuery({
    ...queryPolicy,
    queryKey: ["efficiency-accounts"],
    queryFn: ({ signal }) => fetchAccounts(signal),
  });
  const list = accounts.data ?? [];
  const account =
    selected ?? list.find((a) => a.mode === "enabled")?.id ?? list[0]?.id;
  const result = useQuery({
    ...queryPolicy,
    queryKey: ["quota-efficiency", account, hours],
    enabled: !!account,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ account: account!, hours });
      return response.parse(
        await request("/api/usage/efficiency?" + params, { signal }),
      );
    },
  });
  const error = accounts.error ?? result.error;
  useEffect(() => {
    if (error instanceof ManagementError && error.status === 401)
      owner.invalidate();
  }, [error, owner]);
  if (accounts.isPending) return <Text size="sm">正在读取账号…</Text>;
  if (accounts.isError)
    return (
      <Button variant="light" onClick={() => void accounts.refetch()}>
        重新读取账号
      </Button>
    );
  if (!account) return <Text size="sm">暂无订阅账号。</Text>;
  return (
    <Stack gap="sm">
      <Text size="sm" c="dimmed">
        独立比较当前额度周期内相邻的两个时段。优先使用最长的有效额度窗口，不受页面日期筛选影响。
      </Text>
      <Group align="end" gap="sm">
        <Select
          label="订阅账号"
          size="xs"
          value={account}
          allowDeselect={false}
          onChange={setSelected}
          data={list.map((a) => ({
            value: a.id,
            label: accountName(a.id, list),
          }))}
        />
        <SegmentedControl
          size="xs"
          aria-label="每段时长"
          value={hours}
          onChange={setHours}
          data={["1", "6", "24"].map((v) => ({ value: v, label: v + " 小时" }))}
        />
        <Button
          size="xs"
          variant="light"
          loading={result.isFetching}
          onClick={() => void result.refetch()}
        >
          重新比较
        </Button>
      </Group>
      {result.isError ? (
        <Text size="sm" role="alert">
          {error instanceof ManagementError && error.status === 429
            ? "查询繁忙或数据过多，请稍后重试或缩短时段。"
            : "额度效率暂不可用，请稍后重试。"}
        </Text>
      ) : result.isFetching ? (
        <Text size="sm">正在核对快照和费用…</Text>
      ) : result.data?.state === "ready" ? (
        <Figures data={result.data} offset={offset} />
      ) : (
        result.data && (
          <Text size="sm" role="status">
            {reasons[result.data.state]}
          </Text>
        )
      )}
    </Stack>
  );
}
export function QuotaEfficiency({ offset }: { offset: number }) {
  return (
    <Paper mt="md" p="md" withBorder radius="md">
      <UsageDisclosure title="套餐消耗效率" lazy>
        <Comparison offset={offset} />
      </UsageDisclosure>
    </Paper>
  );
}
