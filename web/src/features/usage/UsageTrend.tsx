import { BarChart } from "@mantine/charts";
import { useState } from "react";
import { Box, Group, SegmentedControl } from "@mantine/core";
import type { UsageReport } from "./api";
import { businessTime, dayStart } from "../../shared/business-day";
import { UsageChartCard } from "../../shared/ui/UsageChartCard";
import styles from "./usage.module.css";

const requests = [
  { name: "admitted", label: "已准入", color: "var(--app-chart-brand-strong)" },
  { name: "rejected", label: "已记录准入前拒绝", color: "brand.3" },
];

export function UsageTrend({ report }: { report: UsageReport }) {
  const [measure, setMeasure] = useState("requests");
  const price = measure === "price";
  const tokens = measure === "tokens";
  const title = price ? "API 等值费用趋势" : tokens ? "Token 趋势" : "请求趋势";
  const series = price
    ? [{ name: "price", label: "API 等值费用 (USD)", color: "teal.6" }]
    : tokens
      ? [
          { name: "input", label: "输入", color: "brand.5" },
          { name: "output", label: "输出", color: "teal.5" },
        ]
      : requests;
  const daily = report.buckets.length > 168;
  const interval = daily ? "按日" : "按小时";
  const timezone = report.timezone ?? "UTC";
  const grouped = new Map<
    number,
    {
      admitted: number;
      rejected: number;
      input: bigint | null;
      output: bigint | null;
      price: bigint | null;
    }
  >();
  for (const point of report.buckets) {
    const at = daily
      ? dayStart(point.atUnixSeconds, report.businessDay?.offsetMinutes)
      : point.atUnixSeconds;
    const item = grouped.get(at) ?? {
      admitted: 0,
      rejected: 0,
      input: null,
      output: null,
      price: null,
    };
    item.admitted += point.admitted;
    item.rejected += point.recordedRejections;
    if (point.inputTokens != null)
      item.input = (item.input ?? 0n) + BigInt(point.inputTokens);
    if (point.outputTokens != null)
      item.output = (item.output ?? 0n) + BigInt(point.outputTokens);
    if (point.apiPicos != null)
      item.price = (item.price ?? 0n) + BigInt(point.apiPicos);
    grouped.set(at, item);
  }
  const points = [...grouped].map(([at, item]) => ({
    at: businessTime(at, report.businessDay?.offsetMinutes).slice(
      5,
      daily ? 10 : 16,
    ),
    input: item.input == null ? null : Number(item.input),
    output: item.output == null ? null : Number(item.output),
    price: item.price == null ? null : Number(item.price) / 1e12,
    admitted: item.admitted,
    rejected: item.rejected,
  }));
  return (
    <UsageChartCard
      title={title}
      caption={
        <Group gap="xs">
          <SegmentedControl
            size="xs"
            value={measure}
            onChange={setMeasure}
            data={[
              { value: "requests", label: "请求" },
              { value: "tokens", label: "Token" },
              { value: "price", label: "费用" },
            ]}
          />
          <span>
            {interval} · {timezone}
          </span>
          {series.map(({ name, color, label }) => (
            <Group key={name} gap={4} wrap="nowrap" c="text">
              <Box
                component="span"
                className={styles.chartLegendDot}
                bg={color}
                aria-hidden="true"
              />
              <span>{label}</span>
            </Group>
          ))}
        </Group>
      }
    >
      <div
        role="img"
        aria-label={`${timezone} ${interval}${title}，已准入 ${report.totals.admitted}，已记录拒绝 ${report.totals.recordedRejections}`}
      >
        <BarChart
          h={176}
          data={points}
          dataKey="at"
          type="stacked"
          series={series}
          barProps={{ isAnimationActive: false }}
        />
        {(price || tokens) && (
          <Box fz="xs" c="dimmed">
            {price
              ? "已计入缓存折扣，仅含可计价文本。"
              : "输入含缓存，原生图片用量另计。"}
            {(report.totals.partial + report.totals.unavailable > 0 ||
              (price &&
                report.buckets.some((p) => (p.apiPriced ?? 0) < p.admitted))) &&
              "存在不完整记录，已知值为下界。"}
          </Box>
        )}
      </div>
    </UsageChartCard>
  );
}
