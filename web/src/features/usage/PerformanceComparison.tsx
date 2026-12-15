import {
  Button,
  Group,
  SegmentedControl,
  Stack,
  Table,
  Text,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  accountName,
  type AccountName,
} from "../../shared/account-presentation";
import { ManagementError } from "../../shared/management";
import { PrivateName } from "../../shared/privacy-mask";
import { fetchPerformance, type UsageFilters } from "./api";
import { LineChart } from "@mantine/charts";
import { businessTime } from "../../shared/business-day";
import { UsageChartCard } from "../../shared/ui/UsageChartCard";
import { duration } from "./format";

function metric(value: number | null, samples: number, rate = false) {
  return (
    <Table.Td>
      {value === null
        ? "—"
        : rate
          ? value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })
          : duration(value)}
      <Text size="xs" c="dimmed">
        {samples} 个样本
      </Text>
    </Table.Td>
  );
}

export function PerformanceComparison({
  filters,
  accounts,
  keyLabels,
  onUnauthorized,
}: {
  filters: UsageFilters;
  accounts?: readonly AccountName[];
  keyLabels: ReadonlyMap<string, string>;
  onUnauthorized: () => void;
}) {
  const [series, setSeries] = useState("tokenP95");
  const [dimension, setDimension] = useState("models");
  const { data, error, refetch } = useQuery({
    queryKey: ["usage", "performance", filters],
    queryFn: ({ signal }) => fetchPerformance(filters, signal),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (error instanceof ManagementError && error.status === 401)
      onUnauthorized();
  }, [error, onUnauthorized]);
  if (error)
    return (
      <Group>
        <Text size="sm" role="alert">
          暂时无法读取性能数据。
        </Text>
        <Button size="xs" variant="light" onClick={() => void refetch()}>
          重试
        </Button>
      </Group>
    );
  if (!data)
    return (
      <Text size="sm" role="status">
        正在统计性能…
      </Text>
    );
  if (!data.overall.requests)
    return (
      <Text size="sm" c="dimmed">
        当前筛选范围内没有已结束的对话生成请求。
      </Text>
    );
  const trends = data.trend ?? [];
  const seriesNames = {
    tokenP95: "首 Token P95",
    tokenMedian: "首 Token 中位数",
    rateMedian: "端到端速率",
    generationMedian: "估算生成速率",
    cacheHitPercent: "缓存命中率",
  };
  const measure = series as keyof typeof seriesNames;
  const rate = measure === "rateMedian" || measure === "generationMedian";
  const points = [];
  const values = new Map(
    trends.map((point) => [point.atUnixSeconds, point.values]),
  );
  if (filters.window && data.intervalSeconds > 0) {
    for (
      let at = filters.window.start;
      at < filters.window.end;
      at += data.intervalSeconds
    ) {
      points.push({
        at: businessTime(at, filters.offsetMinutes).slice(
          5,
          data.intervalSeconds === 3600 ? 16 : 10,
        ),
        value: values.get(at)?.[measure] ?? null,
      });
    }
  }
  const dimensions = {
    models: ["模型", data.models],
    keys: ["Key", data.keys],
    accounts: ["账号", data.accounts],
  } as const;
  const group = dimension as keyof typeof dimensions;
  const [groupLabel, { rows, count }] = dimensions[group];
  return (
    <Stack gap="sm">
      {trends.length > 0 && (
        <UsageChartCard
          title="历史性能趋势"
          caption={data.intervalSeconds === 3600 ? "每小时" : "每 24 小时"}
        >
          <SegmentedControl
            size="xs"
            mb="sm"
            data={Object.entries(seriesNames).map(([value, label]) => ({
              value,
              label,
            }))}
            value={series}
            onChange={setSeries}
          />
          {points.some((p) => p.value !== null) ? (
            <LineChart
              h={200}
              data={points}
              dataKey="at"
              unit={
                measure === "cacheHitPercent" ? "%" : rate ? " Token/s" : " ms"
              }
              series={[
                {
                  name: "value",
                  label: seriesNames[measure],
                  color: "brand.6",
                },
              ]}
              curveType="linear"
              connectNulls={false}
            />
          ) : (
            <Text size="sm">此指标没有可用样本。</Text>
          )}
        </UsageChartCard>
      )}
      <Group justify="space-between">
        <SegmentedControl
          size="sm"
          value={dimension}
          onChange={setDimension}
          data={[
            { value: "models", label: "按模型" },
            { value: "keys", label: "按 Key" },
            { value: "accounts", label: "按账号" },
          ]}
        />
        <Text c="dimmed" size="sm">
          {data.truncated
            ? "仅统计最近 10,000 条"
            : "共 " + data.overall.requests.toLocaleString("zh-CN") + " 条"}
          对话生成请求
          {count > rows.length &&
            " · 按请求量显示前 " + rows.length + " 组，共 " + count + " 组"}
        </Text>
      </Group>
      <Table.ScrollContainer minWidth={950}>
        <Table
          highlightOnHover
          verticalSpacing="sm"
          style={{ fontVariantNumeric: "tabular-nums" }}
        >
          <Table.Thead>
            <Table.Tr>
              {[
                groupLabel,
                "成功率",
                "首 Token 中位数",
                "首 Token P95",
                "首段正文中位数",
                "总耗时中位数",
                "端到端 (Token/s)",
                "估算生成 (Token/s)",
                "缓存命中率",
              ].map((title) => (
                <Table.Th key={title}>{title}</Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {[data.overall, ...rows].map((row, i) => (
              <Table.Tr
                key={i}
                bg={i === 0 ? "var(--mantine-color-default-hover)" : undefined}
              >
                <Table.Th
                  scope="row"
                  maw={200}
                  style={{ overflowWrap: "anywhere" }}
                >
                  {i === 0 ? (
                    "总体"
                  ) : group === "models" ? (
                    (row.name ?? "模型未记录")
                  ) : group === "keys" ? (
                    <PrivateName>
                      {(row.name && keyLabels.get(row.name)) ??
                        row.name ??
                        "Key 未记录"}
                    </PrivateName>
                  ) : (
                    <PrivateName>{accountName(row.name, accounts)}</PrivateName>
                  )}
                </Table.Th>
                <Table.Td>
                  {((row.succeeded * 100) / row.requests).toFixed(1)}%
                  <Text size="xs" c="dimmed">
                    {row.succeeded} / {row.requests}
                  </Text>
                </Table.Td>
                {metric(row.tokenMedian, row.tokenSamples)}
                {metric(row.tokenP95, row.tokenSamples)}
                {metric(row.textMedian, row.textSamples)}
                {metric(row.totalMedian, row.totalSamples)}
                {metric(row.rateMedian, row.rateSamples, true)}
                {metric(row.generationMedian, row.generationSamples, true)}
                <Table.Td>
                  {row.cacheHitPercent === null
                    ? "—"
                    : row.cacheHitPercent.toFixed(1) + "%"}
                  <Text size="xs" c="dimmed">
                    {row.cacheSamples} / {row.requests} 个样本
                  </Text>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      <Text size="xs" c="dimmed">
        耗时与速率只统计成功请求中有记录的样本。首 Token
        包含推理、工具参数等非空增量，首段正文只计输出文字。P95 表示至少 95%
        的样本耗时不超过该值。两项速率均展示中位数。估算生成速率使用完整输出
        Token 和首 Token 之后的时长，缺测或时长为零的样本不参与计算。
        缓存命中率为有效样本的缓存 Token 合计除以输入 Token
        合计。样本须同时记录这两项，且输入大于零。
      </Text>
    </Stack>
  );
}
