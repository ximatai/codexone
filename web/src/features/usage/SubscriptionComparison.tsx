import {
  Button,
  Group,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { ManagementError } from "../../shared/management";
import { usePrivacyMask } from "../../shared/privacy-mask";
import type { UsageFilters } from "./api";
import { UsageDisclosure } from "./UsageDisclosure";
import {
  collectSample,
  compare,
  cost,
  dollars,
  presets,
  SampleLimit,
  type Prices,
  type Sample,
} from "./subscription";

type Props = {
  filters: UsageFilters & { window: { start: number; end: number } };
  onUnauthorized: () => void;
  expected: number;
};
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const labels = ["普通输入", "缓存输入", "输出"];

export function SubscriptionComparison(props: Props) {
  const masked = usePrivacyMask();
  if (masked) return null;
  return (
    <UsageDisclosure title="套餐与 API 费用试算" lazy>
      <Calculator key={JSON.stringify(props.filters)} {...props} />
    </UsageDisclosure>
  );
}

function Calculator({ filters, onUnauthorized, expected }: Props) {
  const [fee, setFee] = useState("100");
  const [rates, setRates] = useState(() => new Map(presets));
  const [result, setResult] = useState<{
    sample: Sample;
    seconds: number;
  } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function cancel() {
    active.current?.abort();
    active.current = null;
    setProgress(null);
  }
  async function run() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setResult(null);
    setError("");
    setProgress(0);
    const seconds =
      Math.min(Math.floor(Date.now() / 1000), filters.window.end) -
      filters.window.start;
    try {
      if (seconds <= 0) {
        setError("请选择已经开始的时间范围。");
        return;
      }
      if (expected > 20000) throw new SampleLimit();
      const sample = await collectSample(
        filters,
        controller.signal,
        setProgress,
      );
      if (!controller.signal.aborted) setResult({ sample, seconds });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ManagementError && e.status === 401) onUnauthorized();
      else
        setError(
          e instanceof SampleLimit
            ? "超过 20,000 条记录或 64 个模型，请缩小范围后重试。"
            : "试算未完成，请缩小范围或稍后重试。",
        );
    } finally {
      if (active.current === controller) {
        active.current = null;
        setProgress(null);
      }
    }
  }
  const monthly = dollars(fee);
  const rows = Array.from(result?.sample.groups ?? [], ([model, group]) => {
    const prices: Prices = rates.get(model) ?? ["", "", ""];
    return { model, prices, count: group.count, amount: cost(group, prices) };
  });
  const total = rows.reduce((sum, r) => sum + (r.amount ?? 0), 0);
  const covered = rows.reduce(
    (sum, r) => sum + (r.amount === null ? 0 : r.count),
    0,
  );
  const missing = rows.some((r) => r.amount === null);
  const match = result?.sample.admitted === expected;
  const summary =
    result && monthly && match && !missing
      ? compare(total, monthly, result.seconds)
      : null;
  return (
    <Stack gap="sm">
      <Text size="sm">
        按当前筛选的文本用量，与全部套餐月费比较。每月按 30
        天折算，今天只计已过时间。多账号请填写合计月费。
      </Text>
      <Group align="end">
        <TextInput
          label="套餐月费（美元）"
          size="xs"
          inputMode="decimal"
          value={fee}
          onChange={(e) => setFee(e.currentTarget.value)}
          error={!monthly ? "请输入正数，最多 7 位整数和 6 位小数" : undefined}
        />
        {progress === null ? (
          <Button size="xs" disabled={!monthly} onClick={run}>
            {result ? "重新试算" : "开始试算"}
          </Button>
        ) : (
          <Button size="xs" variant="light" onClick={cancel}>
            取消读取（已读 {progress} 条）
          </Button>
        )}
      </Group>
      {error && (
        <Text role="alert" c="red" size="sm">
          {error}
        </Text>
      )}
      {result && (
        <>
          <Text size="sm" role="status">
            已计入 {covered} / {result.sample.admitted} 条准入记录 · 长上下文{" "}
            {result.sample.long} · Fast {result.sample.fast} · Ultrafast{" "}
            {result.sample.ultra} · 未返回档位按标准价 {result.sample.assumed}{" "}
            条
          </Text>
          {result.sample.excluded > 0 && (
            <Text size="sm" c="dimmed">
              已排除 {result.sample.excluded}{" "}
              条图片、用量不完整或档位不支持的记录。下方仅比较已计入的文本用量。
            </Text>
          )}
          {!match && (
            <Text size="sm">
              明细数与汇总不一致，请刷新或缩小范围后重试。暂不推算月费。
            </Text>
          )}
          {missing && (
            <Text size="sm">请补齐单价。每项最多 7 位整数和 6 位小数。</Text>
          )}
          {!covered && !missing && (
            <Text size="sm">这个范围内没有可试算的文本用量。</Text>
          )}
          {covered > 0 && (
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              {[
                ["API 等值费用", usd.format(total)],
                ["同期套餐成本", summary ? usd.format(summary.plan) : "—"],
                [
                  summary && summary.saving < 0 ? "套餐多付" : "同期节省金额",
                  summary ? usd.format(Math.abs(summary.saving)) : "—",
                ],
                [
                  "按 30 天折算 API",
                  summary ? usd.format(summary.projected) : "—",
                ],
              ].map(([label, value]) => (
                <div key={label}>
                  <Text size="xs" c="dimmed">
                    {label}
                  </Text>
                  <Text fw={600}>{value}</Text>
                </div>
              ))}
            </SimpleGrid>
          )}
          {summary && (
            <Text size="sm">
              套餐成本约为 API 的{" "}
              {(100 / summary.ratio).toLocaleString("zh-CN", {
                maximumFractionDigits: 2,
              })}
              %
              {summary.ratio >= 1
                ? "，相当于 1 / " + summary.ratio.toFixed(2)
                : "，按此用量直接调用更便宜"}
              。
            </Text>
          )}
          {rows.length > 0 && (
            <>
              <Group justify="space-between">
                <Text size="sm" fw={500}>
                  试算单价（美元 / 百万 Token）
                </Text>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  onClick={() => setRates(new Map(presets))}
                >
                  恢复预设
                </Button>
              </Group>
              <Table.ScrollContainer minWidth={620}>
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>模型</Table.Th>
                      <Table.Th>条数</Table.Th>
                      {labels.map((label) => (
                        <Table.Th key={label}>{label}</Table.Th>
                      ))}
                      <Table.Th>API 等值</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {rows.map(({ model, prices, count, amount }) => (
                      <Table.Tr key={model}>
                        <Table.Td>{model}</Table.Td>
                        <Table.Td>{count}</Table.Td>
                        {prices.map((value, index) => (
                          <Table.Td key={index}>
                            <TextInput
                              size="xs"
                              aria-label={model + " " + labels[index]}
                              inputMode="decimal"
                              value={value}
                              error={dollars(value) === null}
                              onChange={(e) => {
                                const next: Prices = [...prices];
                                next[index] = e.currentTarget.value;
                                setRates(new Map(rates).set(model, next));
                              }}
                            />
                          </Table.Td>
                        ))}
                        <Table.Td>
                          {amount === null ? "—" : usd.format(amount)}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </>
          )}
        </>
      )}
      <Text size="xs" c="dimmed">
        仅在点击试算时读取明细，最多 20,000 条、64
        个模型。月费与单价仅用于本次试算，不影响账本和额度。预设按 2026-12-15
        标准价。输入超过 272,000 Token 时整笔输入与缓存按 2 倍、输出按 1.5
        倍计算。实际 Fast 按 2 倍、Ultrafast 按 3 倍计算。未计缓存写入附加费用。
      </Text>
    </Stack>
  );
}
