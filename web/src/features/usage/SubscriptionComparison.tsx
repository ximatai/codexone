import { apiAmount as money } from "../../shared/presentation";
import { IconAdjustments } from "@tabler/icons-react";
import { CostVisuals } from "./CostVisuals";
import styles from "./cost.module.css";

import {
  Paper,
  SegmentedControl,
  Title,
  Progress,
  Button,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  dayStart,
  businessTime,
  businessDate,
  timezone,
} from "../../shared/business-day";
import { ManagementError } from "../../shared/management";
import { usePrivacyMask } from "../../shared/privacy-mask";
import {
  fetchForecastWeek,
  fetchCostReport,
  type CostTotals,
  type UsageFilters,
} from "./api";
import { UsageDisclosure } from "./UsageDisclosure";
import {
  comparisonDefaults,
  loadComparisonPreferences,
  compareCost,
  customAmounts,
  cycleFraction,
  monthlyCycle,
  rateInputs,
  readRate,
  type RateInputs,
  readCycle,
  readFee,
  saveComparisonPreferences,
} from "./subscription";

type WindowMode = "filtered" | "cycle";
type Props = {
  onUnauthorized: () => void;
  labels?: ReadonlyMap<string, string>;
} & (
  | {
      standalone: true;
      filters: UsageFilters;
    }
  | {
      standalone?: undefined;
      filters: UsageFilters & { window: { start: number; end: number } };
    }
);
type Report = Awaited<ReturnType<typeof fetchCostReport>>;
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const amount = (picos: string) => Number(picos) / 1e12;

export function SubscriptionComparison(props: Props) {
  const masked = usePrivacyMask();
  if (masked) return null;
  if (props.standalone)
    return <Calculator key={props.filters.offsetMinutes} {...props} />;
  return (
    <UsageDisclosure title="套餐价值与 API 费用" lazy>
      <Calculator key={JSON.stringify(props.filters)} {...props} />
    </UsageDisclosure>
  );
}

// Wake at business midnight or when a suspended page becomes active.
// The query depends on the resolved interval, so a normal day change
// inside the same renewal cycle does not start another read.
function useBusinessToday(offset: number, trackDay: boolean) {
  const [today, setToday] = useState(() => dayStart(Date.now() / 1000, offset));
  useEffect(() => {
    if (!trackDay) return;
    const sync = () => setToday(dayStart(Date.now() / 1000, offset));
    const timer = setTimeout(
      sync,
      Math.max(0, (today + 86400) * 1000 - Date.now()),
    );
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("pageshow", sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("pageshow", sync);
    };
  }, [today, offset, trackDay]);
  return [today, setToday] as const;
}

function rangeChoices(monthly: boolean, days: number | null) {
  const lengths = new Set([1, 7, 30]);
  if (!monthly && days) lengths.add(days);
  const choices = [...lengths]
    .sort((a, b) => a - b)
    .map((n) => ({
      value: String(n),
      label: n === 1 ? "今天" : "近 " + n + " 天",
    }));
  if (monthly) choices.unshift({ value: "cycle", label: "当前续费周期" });
  return choices;
}

function Calculator({ standalone, filters, labels, onUnauthorized }: Props) {
  const [preferences, setPreferences] = useState(loadComparisonPreferences);
  const [selectedDays, setSelectedDays] = useState<number | null>(null);
  const [localMode, setLocalMode] = useState<WindowMode>("filtered");
  const windowMode = standalone
    ? selectedDays === null
      ? "cycle"
      : "filtered"
    : localMode;
  // Preserve a manual click if the browser suspended our midnight timer.
  const [requestedCycle, setRequestedCycle] = useState<number | null>(null);
  function setWindowMode(mode: WindowMode) {
    setRequestedCycle(null);
    setLocalMode(mode);
  }

  const [overrides, setOverrides] = useState<Record<string, RateInputs>>({});
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const fee = readFee(preferences.fee);
  const days = readCycle(preferences.cycleDays);
  const renewalDay = readCycle(preferences.renewalDay);
  const offset = filters.offsetMinutes ?? 0;
  const monthly = preferences.cycleMode === "monthly";
  const trackDay = !!standalone || monthly;
  const [today, setToday] = useBusinessToday(offset, trackDay);
  const cycle =
    monthly && renewalDay !== null
      ? monthlyCycle(today, renewalDay, offset)
      : null;
  // A fixed-length plan has no known billing anchor. Use a rolling window.
  const rollingDays = selectedDays ?? days;
  const validRange =
    !standalone || selectedDays !== null || (monthly ? !!cycle : days !== null);
  const range =
    windowMode === "cycle" && cycle
      ? cycle
      : standalone
        ? {
            start: today - ((rollingDays ?? 1) - 1) * 86400,
            end: today + 86400,
          }
        : filters.window;
  const client = useQueryClient();
  const queryKey = [
    "cost-report",
    standalone ? range : { ...filters, windowMode, window: range },
  ];
  const query = useQuery({
    queryKey,
    enabled: standalone
      ? validRange
      : windowMode === "cycle" && requestedCycle === range.start,
    queryFn: ({ signal }) =>
      fetchCostReport({ ...filters, window: range }, signal),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const loading = query.isFetching;
  const report = !validRange || loading || query.isError ? null : query.data;
  const failure = query.error;
  useEffect(() => {
    if (failure instanceof ManagementError && failure.status === 401)
      onUnauthorized();
  }, [failure, onUnauthorized]);
  const error =
    !validRange || !failure || loading
      ? ""
      : failure instanceof ManagementError && failure.status === 429
        ? "用量查询正忙或超过处理上限。请稍后重试或缩小范围。"
        : "费用分析暂不可用，请稍后重试。";
  function cancel() {
    void client.cancelQueries({ queryKey, exact: true });
  }
  function run() {
    const current = dayStart(Date.now() / 1000, offset);
    if (current !== today) {
      setToday(current);
      if (windowMode === "cycle" && cycle && renewalDay !== null) {
        const next = monthlyCycle(current, renewalDay, offset);
        if (next.start !== cycle.start) {
          if (!standalone) setRequestedCycle(next.start);
          return;
        }
      } else if (standalone) return;
    }
    if (standalone)
      void client.invalidateQueries({
        queryKey: ["usage", "forecast", today, offset],
        refetchType: "none",
      });
    void query.refetch();
  }

  function changePlan(patch: Partial<typeof comparisonDefaults>) {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    if (
      !standalone &&
      windowMode === "cycle" &&
      (patch.cycleMode !== undefined || patch.renewalDay !== undefined)
    ) {
      setRequestedCycle(null);
      if (next.cycleMode === "fixed" || readCycle(next.renewalDay) === null)
        setWindowMode("filtered");
    }
    if (
      readFee(next.fee) !== null &&
      readCycle(next.cycleDays) !== null &&
      readCycle(next.renewalDay) !== null
    )
      saveComparisonPreferences(next);
  }

  const fraction = report
    ? cycleFraction(
        preferences,
        offset,
        report.startUnixSeconds,
        report.endUnixSeconds,
      )
    : null;
  const plan = fee !== null && fraction !== null ? fee * fraction : null;
  const totals = report?.totals;
  const gaps = totals ? coverage(totals) : [];
  const scopeIsFiltered = !!(
    filters.key ||
    filters.model ||
    filters.account ||
    filters.client ||
    filters.clientVersion ||
    filters.transport ||
    filters.reasoningEffort ||
    filters.mode ||
    filters.failure ||
    filters.state ||
    filters.fault ||
    filters.outcome ||
    filters.failedOnly ||
    filters.rejectedOnly
  );
  const cycleDays = monthly
    ? cycle
      ? (cycle.end - cycle.start) / 86400
      : null
    : days;
  // Read only after the main report releases the single usage reader.
  const forecast = useQuery({
    queryKey: ["usage", "forecast", today, offset],
    enabled: !!standalone && !!report && !scopeIsFiltered && cycleDays !== null,
    queryFn: ({ signal }) => fetchForecastWeek(today, offset, signal),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useEffect(() => {
    if (
      forecast.error instanceof ManagementError &&
      forecast.error.status === 401
    )
      onUnauthorized();
  }, [forecast.error, onUnauthorized]);
  const windowHasUnlocatedUsage =
    report?.archived || report?.historicalWithoutTime;
  const defaultComparison =
    totals?.priced && !windowHasUnlocatedUsage
      ? compareCost(amount(totals.apiPicos), fee, fraction)
      : null;
  const sampleOnly = gaps.length > 0 || scopeIsFiltered;
  const models = report?.byModel ?? [];
  const adjustable = models.flatMap((model) =>
    model.name && model.repricing.requests
      ? [{ ...model, name: model.name }]
      : [],
  );
  const editing =
    adjustable.find(({ name }) => name === selectedModel) ?? adjustable[0];
  const inputs = editing
    ? Object.hasOwn(overrides, editing.name)
      ? overrides[editing.name]
      : rateInputs(editing.repricing)
    : null;

  const custom = models.some(
    ({ name }) => name !== null && Object.hasOwn(overrides, name),
  )
    ? models.reduce(
        (result, model) => {
          const rates =
            model.name && Object.hasOwn(overrides, model.name)
              ? overrides[model.name]
              : undefined;
          const custom = rates && customAmounts(model.repricing, rates);
          if (rates && !custom) result.invalid = true;
          if (custom) {
            result.priced += model.repricing.requests;
            result.quarters += custom.quarters;
            result.longContextQuarters += custom.longContextQuarters;
          } else {
            result.priced += model.totals.priced;
            result.quarters += BigInt(model.totals.apiPicos) * 4n;
            result.longContextQuarters +=
              BigInt(model.totals.longContextPremiumPicos) * 4n;
          }
          return result;
        },
        { invalid: false, priced: 0, quarters: 0n, longContextQuarters: 0n },
      )
    : null;
  const customApi =
    custom && !custom.invalid && custom.priced
      ? Number(custom.quarters) / 4e12
      : null;
  const customComparison =
    customApi === null || windowHasUnlocatedUsage
      ? null
      : compareCost(customApi, fee, fraction);

  const action = !validRange ? null : loading ? (
    <Button size="xs" variant="light" onClick={cancel}>
      取消分析
    </Button>
  ) : (
    <Button size="xs" onClick={run}>
      {report ? "重新分析" : "分析用量"}
    </Button>
  );
  const period =
    preferences.cycleMode === "monthly"
      ? "每月 " + preferences.renewalDay + " 日续费"
      : preferences.cycleDays + " 天";
  const preferencesText =
    (fee === null ? "待设置" : usd.format(fee)) + " / " + period;
  return (
    <Stack gap="md">
      {standalone && (
        <>
          <Group justify="space-between" gap="xs">
            <SegmentedControl
              size="xs"
              aria-label="分析时段"
              value={String(selectedDays ?? (monthly ? "cycle" : days))}
              onChange={(value) => {
                setToday(dayStart(Date.now() / 1000, offset));
                setSelectedDays(
                  value === "cycle" || (!monthly && Number(value) === days)
                    ? null
                    : Number(value),
                );
              }}
              data={rangeChoices(monthly, days)}
            />
            <Group gap="xs">
              <Button
                size="xs"
                variant="default"
                aria-expanded={settings}
                leftSection={<IconAdjustments size={15} />}
                onClick={() => setSettings(!settings)}
              >
                套餐设置
              </Button>
              {action}
            </Group>
          </Group>
          <Text size="sm" c="dimmed">
            {validRange ? (
              <>
                {businessDate(range.start, offset)} 至{" "}
                {businessDate(range.end - 1, offset)} · {timezone(offset)} · 按{" "}
                {preferencesText} 估算
                {report &&
                  " · 截至 " + businessTime(report.endUnixSeconds, offset)}
              </>
            ) : (
              "请在套餐设置中填写有效的续费周期。"
            )}
          </Text>
        </>
      )}
      {(!standalone || settings) && (
        <Stack gap="sm">
          <Text size="sm">
            {!standalone && (
              <>
                分析范围 {businessDate(range.start, offset)} 至{" "}
                {businessDate(range.end - 1, offset)}（业务日）。
              </>
            )}
            填写全部账号每个续费周期的费用。同期成本按已过时长折算。
            {standalone &&
              !monthly &&
              "固定天数没有指定续费日，默认从今天往前推算，包含今天。"}
          </Text>
          <Group align="end">
            <TextInput
              label="套餐月费（美元）"
              size="xs"
              inputMode="decimal"
              value={preferences.fee}
              onChange={(e) => changePlan({ fee: e.currentTarget.value })}
              error={
                fee === null
                  ? "请输入正数，最多 7 位整数和 6 位小数"
                  : undefined
              }
            />
            <Select
              label="续费方式"
              size="xs"
              allowDeselect={false}
              value={preferences.cycleMode}
              onChange={(value) =>
                changePlan({
                  cycleMode: value === "monthly" ? "monthly" : "fixed",
                })
              }
              data={[
                { value: "fixed", label: "固定天数" },
                { value: "monthly", label: "每月指定日" },
              ]}
            />
            {preferences.cycleMode === "monthly" ? (
              <TextInput
                label="每月续费日"
                size="xs"
                inputMode="numeric"
                value={preferences.renewalDay}
                onChange={(e) =>
                  changePlan({ renewalDay: e.currentTarget.value })
                }
                error={
                  renewalDay === null ? "请输入 1 至 31 的整数" : undefined
                }
              />
            ) : (
              <TextInput
                label="续费周期（天）"
                size="xs"
                inputMode="numeric"
                value={preferences.cycleDays}
                onChange={(e) =>
                  changePlan({ cycleDays: e.currentTarget.value })
                }
                error={days === null ? "请输入 1 至 31 的整数" : undefined}
              />
            )}
            <Button
              size="xs"
              variant="subtle"
              onClick={() => {
                saveComparisonPreferences();
                setPreferences(comparisonDefaults);
                if (standalone) setSelectedDays(null);
                else setWindowMode("filtered");
              }}
            >
              重置套餐偏好
            </Button>
            {!standalone && action}{" "}
          </Group>
          {cycle && (
            <Group>
              <Text size="xs" c="dimmed">
                当前续费周期 {businessDate(cycle.start, offset)} 至{" "}
                {businessDate(cycle.end, offset)} 零时
                {" · "}
                {timezone(offset)} · 短月在月底续费
              </Text>
              {!standalone && (
                <Button
                  size="compact-xs"
                  variant="light"
                  onClick={() => {
                    setToday(dayStart(Date.now() / 1000, offset));
                    setWindowMode(
                      windowMode === "cycle" ? "filtered" : "cycle",
                    );
                  }}
                >
                  {windowMode === "cycle"
                    ? "使用页面日期范围"
                    : "使用当前续费周期"}
                </Button>
              )}
              {!standalone && windowMode === "cycle" && (
                <Text size="xs">分析范围已切换至当前续费周期。</Text>
              )}
            </Group>
          )}
        </Stack>
      )}
      {error && (
        <Text role="alert" c="red" size="sm">
          {error}
        </Text>
      )}
      {report && totals && (
        <>
          {(gaps.length > 0 ||
            report.archived ||
            report.historicalWithoutTime) && (
            <Text size="sm" c="dimmed">
              {[
                ...gaps,
                report.archived ? "区间可能包含已归档的日汇总" : "",
                report.historicalWithoutTime
                  ? "存在无法定位到时间窗口的旧记录"
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              。仅显示已覆盖费用。
              {totals.missingWrites > 0 &&
                "缺失写入证据的输入暂按普通输入计价。"}
            </Text>
          )}
          {scopeIsFiltered && (
            <Text size="xs" c="dimmed">
              选中范围的用量与全部账号的同期套餐成本比较。
            </Text>
          )}
          {!totals.admitted && (
            <Text size="sm">这个范围内没有可分析的准入记录。</Text>
          )}
          {standalone ? (
            <CostVisuals
              totals={totals}
              cycleDays={scopeIsFiltered ? null : cycleDays}
              week={forecast.isError ? null : forecast.data}
              forecastError={forecast.isError}
              comparison={defaultComparison}
              plan={plan}
              partial={sampleOnly || !!windowHasUnlocatedUsage}
            />
          ) : (
            <>
              <SimpleGrid cols={{ base: 2, lg: 4 }}>
                {[
                  [
                    "默认费率 API 等值费用",
                    totals.priced ? money(totals.apiPicos) : "—",
                  ],
                  ["同期套餐成本", plan === null ? "—" : usd.format(plan)],
                  [
                    "长上下文额外费用",
                    totals.priced ? money(totals.longContextPremiumPicos) : "—",
                  ],
                  [
                    "缓存折扣节省",
                    totals.priced ? money(totals.cacheReadSavingsPicos) : "—",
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
              {defaultComparison && (
                <ComparisonFigures
                  comparison={defaultComparison}
                  reference={sampleOnly}
                />
              )}
              <CostEvidence totals={totals} />{" "}
            </>
          )}
          {totals.admitted > 0 && (
            <CostDetails
              report={report}
              labels={labels}
              standalone={!!standalone}
            />
          )}
          {standalone && (
            <UsageDisclosure title="计价依据与请求覆盖" lazy>
              <CostEvidence totals={totals} />{" "}
            </UsageDisclosure>
          )}
          {editing && inputs && (
            <UsageDisclosure title="自定义模型单价" lazy>
              <Stack gap="xs">
                <Text size="xs" c="dimmed">
                  美元 / 百万 Token · 此次面板内有效。未编辑模型使用默认费率。
                  缓存写入使用普通输入自定义单价的 1.25 倍（30 分钟）或 2.5
                  倍（12 小时）。
                </Text>
                {!editing.repricing.defaultRates && (
                  <Text size="xs" c="dimmed">
                    此模型暂无默认费率。自定义试算沿用通用长上下文和 Fast 倍率。
                  </Text>
                )}
                <Group align="end">
                  <Select
                    label="编辑模型"
                    size="xs"
                    allowDeselect={false}
                    value={editing.name}
                    data={adjustable.map(({ name }) => name)}
                    onChange={setSelectedModel}
                  />
                  {(["普通输入单价", "缓存读取单价", "输出单价"] as const).map(
                    (label, index) => (
                      <TextInput
                        key={label}
                        label={label}
                        size="xs"
                        inputMode="decimal"
                        value={inputs[index]}
                        onChange={(event) => {
                          const next: RateInputs = [...inputs];
                          next[index] = event.currentTarget.value;
                          setOverrides((saved) => ({
                            ...saved,
                            [editing.name]: next,
                          }));
                        }}
                        error={
                          readRate(inputs[index]) === null &&
                          Object.hasOwn(overrides, editing.name)
                            ? "请输入非负数，最多 7 位整数和 6 位小数"
                            : undefined
                        }
                      />
                    ),
                  )}
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={!Object.hasOwn(overrides, editing.name)}
                    onClick={() =>
                      setOverrides((saved) => {
                        const next = { ...saved };
                        delete next[editing.name];
                        return next;
                      })
                    }
                  >
                    恢复此模型默认单价
                  </Button>
                </Group>
                {custom?.invalid && (
                  <Text size="sm">
                    补齐已编辑模型的三项单价以更新自定义结果。
                  </Text>
                )}
                {custom && customApi !== null && (
                  <Text size="sm">
                    自定义费率 API 等值费用 {usd.format(customApi)}
                    {" · "}长上下文额外费用{" "}
                    {usd.format(Number(custom.longContextQuarters) / 4e12)}
                    {" · "}计入 {custom.priced.toLocaleString()} /{" "}
                    {totals.admitted.toLocaleString()} 条
                  </Text>
                )}
                {customComparison && (
                  <ComparisonFigures comparison={customComparison} reference />
                )}
              </Stack>
            </UsageDisclosure>
          )}
          <Text size="xs" c="dimmed">
            美元 · 费率版本 {report.priceVersion} · 仅用于比较本窗口已观测用量
          </Text>
        </>
      )}
    </Stack>
  );
}

function ComparisonFigures({
  comparison,
  reference,
}: {
  comparison: NonNullable<ReturnType<typeof compareCost>>;
  reference: boolean;
}) {
  const ratio = comparison.percent.toLocaleString("zh-CN", {
    maximumFractionDigits: 2,
  });
  const divisor = comparison.divisor.toLocaleString("zh-CN", {
    maximumFractionDigits: 2,
  });
  return (
    <Text size="sm">
      {reference ? "已计入文本样本参考" : "完整窗口用量试算"}
      {" · "}同期套餐成本占 API {ratio}%
      {comparison.divisor >= 1 && `（相当于 API 的 1/${divisor}）`}
      {" · "}
      {comparison.difference >= 0 ? "API 费用高出" : "套餐成本高出"}{" "}
      {usd.format(Math.abs(comparison.difference))}
    </Text>
  );
}

function coverage(totals: CostTotals) {
  return (
    [
      ["用量缺失", totals.missingUsage],
      ["图片或 SVG", totals.media],
      ["未有模型费率", totals.missingPrice],
      ["档位费率未覆盖", totals.unsupportedTier],
      ["档位未报告，暂用标准价", totals.unreportedTier],
      ["缓存写入证据缺失", totals.missingWrites],
    ] as const
  ).flatMap(([label, count]) =>
    count ? [label + " " + count.toLocaleString()] : [],
  );
}

function Share({ part, total }: { part: number; total: number }) {
  if (!total) return <>—</>;
  const percent = (100 * part) / total;
  return (
    <Group gap="sm" wrap="nowrap">
      <Progress w={80} size={6} color="indigo.4" value={percent} />
      <Text size="sm">{percent.toFixed(1)}%</Text>
    </Group>
  );
}

function CostEvidence({ totals }: { totals: CostTotals }) {
  return (
    <>
      {" "}
      <Text size="sm" role="status">
        可试算 {totals.priced.toLocaleString()} /{" "}
        {totals.admitted.toLocaleString()} 条准入记录
        {" · "}长上下文 {totals.longContext.toLocaleString()}
        {" · "}标准 {totals.standard.toLocaleString()}
        {" · "}Fast {totals.fast.toLocaleString()}
        {" · "}Ultrafast {totals.ultrafast.toLocaleString()}
      </Text>
      {totals.priced > 0 && (
        <Text size="sm">
          普通输入 {money(totals.ordinaryPicos)} · 缓存读取{" "}
          {money(totals.cacheReadPicos)}
          {" · "}已观测缓存写入 {money(totals.cacheWritePicos)}
          （比普通输入多 {money(totals.cacheWritePremiumPicos)}）{" · "}
          输出 {money(totals.outputPicos)}
          {" · "}写入 Token 30 分钟{" "}
          {BigInt(totals.write30mTokens).toLocaleString()} / 12 小时{" "}
          {BigInt(totals.write12hTokens).toLocaleString()}
        </Text>
      )}
    </>
  );
}
function CostDetails({
  report,
  labels,
  standalone,
}: Pick<Props, "labels"> & { report: Report; standalone: boolean }) {
  const [dimension, setDimension] = useState<"model" | "key">("model");
  return (
    <Paper withBorder={standalone} p={standalone ? "lg" : 0} radius="md">
      <Group justify="space-between" mb="sm">
        <Title order={3}>费用明细</Title>
        <SegmentedControl
          aria-label="费用分组"
          size="xs"
          value={dimension}
          data={[
            { value: "model", label: "按模型" },
            { value: "key", label: "按 Key" },
          ]}
          onChange={(value) => setDimension(value === "key" ? "key" : "model")}
        />
      </Group>
      <div className={styles.details}>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{dimension === "model" ? "模型" : "Key"}</Table.Th>
              <Table.Th>覆盖 / 准入</Table.Th>
              <Table.Th>API 等值</Table.Th>
              {standalone && <Table.Th>费用占比</Table.Th>}
              <Table.Th>缓存折扣节省</Table.Th>
              <Table.Th>缓存写入费用</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(dimension === "model" ? report.byModel : report.byKey)
              .slice()
              .sort(
                (a, b) => amount(b.totals.apiPicos) - amount(a.totals.apiPicos),
              )
              .map(({ name, totals }) => (
                <Table.Tr key={name ?? ""}>
                  <Table.Td>
                    {name && dimension === "key"
                      ? (labels?.get(name) ?? name)
                      : (name ?? "未记录")}
                    {coverage(totals).length > 0 && (
                      <Text size="xs" c="dimmed">
                        {coverage(totals).join(" · ")}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td data-label="覆盖 / 准入">
                    {totals.priced.toLocaleString()} /{" "}
                    {totals.admitted.toLocaleString()}
                  </Table.Td>
                  <Table.Td data-label="API 等值">
                    {totals.priced ? money(totals.apiPicos) : "—"}
                  </Table.Td>
                  {standalone && (
                    <Table.Td data-label="费用占比">
                      <Share
                        part={amount(totals.apiPicos)}
                        total={amount(report.totals.apiPicos)}
                      />
                    </Table.Td>
                  )}
                  <Table.Td data-label="缓存折扣节省">
                    {totals.priced ? money(totals.cacheReadSavingsPicos) : "—"}
                  </Table.Td>
                  <Table.Td data-label="缓存写入费用">
                    {totals.priced ? money(totals.cacheWritePicos) : "—"}
                  </Table.Td>
                </Table.Tr>
              ))}
          </Table.Tbody>
        </Table>
      </div>
    </Paper>
  );
}
