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
  onUnauthorized,
}: {
  filters: UsageFilters;
  accounts?: readonly AccountName[];
  onUnauthorized: () => void;
}) {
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
  const byModel = dimension === "models";
  const { rows, count } = byModel ? data.models : data.accounts;
  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <SegmentedControl
          size="sm"
          value={dimension}
          onChange={setDimension}
          data={[
            { value: "models", label: "按模型" },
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
      <Table.ScrollContainer minWidth={820}>
        <Table
          highlightOnHover
          verticalSpacing="sm"
          style={{ fontVariantNumeric: "tabular-nums" }}
        >
          <Table.Thead>
            <Table.Tr>
              {[
                byModel ? "模型" : "账号",
                "成功率",
                "首 Token 中位数",
                "首 Token P95",
                "首段正文中位数",
                "总耗时中位数",
                "速率中位数 (Token/s)",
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
                  ) : byModel ? (
                    (row.name ?? "模型未记录")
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
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      <Text size="xs" c="dimmed">
        耗时与速率只统计成功请求中有记录的样本。首 Token
        包含推理、工具参数等非空增量，首段正文只计输出文字。P95 表示至少 95%
        的样本耗时不超过该值。
      </Text>
    </Stack>
  );
}
