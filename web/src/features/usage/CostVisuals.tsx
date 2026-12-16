import {
  Badge,
  Group,
  Paper,
  Progress,
  RingProgress,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import type { CostTotals } from "./api";
import type { compareCost } from "./subscription";
import styles from "./cost.module.css";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const amount = (picos: string) => Number(picos) / 1e12;
type Figures = {
  totals: CostTotals;
  plan: number | null;
  comparison: ReturnType<typeof compareCost>;
  partial: boolean;
  compact?: boolean;
};
export function CostVisuals({
  totals,
  plan,
  comparison,
  partial,
  compact,
}: Figures) {
  const api = amount(totals.apiPicos);
  const equivalent = totals.priced ? usd.format(api) : "—";
  const paid = plan === null ? "—" : usd.format(plan);
  const delta = comparison?.difference ?? 0;
  const color = delta < 0 ? "orange" : "teal";
  const caption = delta < 0 ? "套餐多支出" : "预计节省";
  const difference = comparison ? usd.format(Math.abs(delta)) : "—";
  const ratio = comparison
    ? comparison.divisor >= 1
      ? "1/" +
        comparison.divisor.toLocaleString("zh-CN", { maximumFractionDigits: 2 })
      : comparison.percent.toFixed(1) + "%"
    : "—";
  const parts = [
    {
      name: "普通输入",
      color: "indigo.4",
      value: amount(totals.ordinaryPicos),
    },
    { name: "输出", color: "teal.5", value: amount(totals.outputPicos) },
    { name: "缓存读取", color: "cyan.5", value: amount(totals.cacheReadPicos) },
    {
      name: "缓存写入",
      color: "grape.4",
      value: amount(totals.cacheWritePicos),
    },
  ];
  if (compact)
    return (
      <div className={styles.metrics}>
        <Metric label="API 等值" value={equivalent} />
        <Metric label="同期套餐成本" value={paid} />
        <Metric label={caption} value={difference} color={color} />
        <Metric label="套餐 / API" value={ratio} />
      </div>
    );
  const peak = Math.max(api, plan ?? 0);
  return (
    <>
      <div className={styles.panels}>
        <Paper withBorder p="lg" radius="md">
          <Group justify="space-between">
            <Title order={3}>{comparison ? caption : "费用对比"}</Title>
            <Badge variant="light" color={partial ? "orange" : "gray"}>
              {partial ? "仅已计入样本" : "默认费率"}
            </Badge>
          </Group>
          <Group align="center" gap="sm" my="md">
            <Text c={comparison ? color : undefined} className={styles.big}>
              {difference}
            </Text>
            {comparison && (
              <Text size="sm">
                套餐成本相当于 API 的 <b>{ratio}</b>
              </Text>
            )}
          </Group>
          <Stack gap="sm">
            {[
              ["API 等值费用", equivalent, api, "indigo.4"],
              ["同期套餐成本", paid, plan, "teal.5"],
            ].map(([name, value, n, tint]) => (
              <div key={name}>
                <Group justify="space-between" mb={5}>
                  <Text size="sm">{name}</Text>
                  <b>{value}</b>
                </Group>
                <Progress
                  size={9}
                  color={String(tint)}
                  value={peak && comparison ? (Number(n) / peak) * 100 : 0}
                />
              </div>
            ))}
          </Stack>
        </Paper>
        <Paper withBorder p="lg" radius="md">
          <Title order={3}>API 费用构成</Title>
          <div className={styles.chart}>
            <RingProgress
              size={168}
              thickness={15}
              sections={parts.map((p) => ({
                color: p.color,
                value: api ? (p.value / api) * 100 : 0,
              }))}
              label={
                <div style={{ textAlign: "center" }}>
                  <Text size="xs" c="dimmed">
                    API 等值
                  </Text>
                  <Text fw={700} size="lg">
                    {equivalent}
                  </Text>
                </div>
              }
            />
            <Stack gap="sm" className={styles.legend}>
              {parts.map((p) => (
                <Group key={p.name} gap="xs">
                  <Text c={p.color} aria-hidden>
                    ●
                  </Text>
                  <Text size="sm">{p.name}</Text>
                  <Text size="sm" fw={600} ml="auto">
                    {totals.priced ? usd.format(p.value) : "—"}
                  </Text>
                </Group>
              ))}
            </Stack>
          </div>
        </Paper>
      </div>
      <Paper withBorder p="lg" radius="md" className={styles.metrics}>
        <Metric
          label="折算整周期 API 费用"
          value={comparison ? usd.format(comparison.cycleApi) : "—"}
        />
        <Metric
          label="缓存命中节省"
          value={
            totals.priced
              ? usd.format(amount(totals.cacheReadSavingsPicos))
              : "—"
          }
        />
        <Metric
          label="长上下文加价（已含）"
          value={
            totals.priced
              ? usd.format(amount(totals.longContextPremiumPicos))
              : "—"
          }
        />
        <Metric
          label="已计价 / 准入请求"
          value={
            totals.priced.toLocaleString() +
            " / " +
            totals.admitted.toLocaleString()
          }
        />
      </Paper>
    </>
  );
}
function Metric({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color?: string;
}) {
  return (
    <div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text mt={4} fw={650} size="xl" c={color}>
        {value}
      </Text>
    </div>
  );
}
