import {
  Button,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { ManagementError } from "../../shared/management";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { fetchCostReport, type CostTotals, type UsageFilters } from "./api";
import { UsageDisclosure } from "./UsageDisclosure";
import {
  comparisonDefaults,
  loadComparisonPreferences,
  planForWindow,
  readCycle,
  readFee,
  saveComparisonPreferences,
} from "./subscription";

type Props = {
  filters: UsageFilters & { window: { start: number; end: number } };
  onUnauthorized: () => void;
  labels?: ReadonlyMap<string, string>;
};
type Report = Awaited<ReturnType<typeof fetchCostReport>>;
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const amount = (picos: string) => Number(picos) / 1e12;
const money = (picos: string) => usd.format(amount(picos));

export function SubscriptionComparison(props: Props) {
  const masked = usePrivacyMask();
  if (masked) return null;
  return (
    <UsageDisclosure title="套餐价值与 API 费用" lazy>
      <Calculator key={JSON.stringify(props.filters)} {...props} />
    </UsageDisclosure>
  );
}

function Calculator({ filters, labels, onUnauthorized }: Props) {
  const [preferences, setPreferences] = useState(loadComparisonPreferences);
  const [report, setReport] = useState<Report | null>(null);
  const [dimension, setDimension] = useState<"model" | "key">("model");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  function changePlan(patch: Partial<typeof comparisonDefaults>) {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    if (readFee(next.fee) !== null && readCycle(next.cycleDays) !== null)
      saveComparisonPreferences(next);
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    setLoading(false);
  }

  async function run() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setReport(null);
    setLoading(true);
    try {
      const result = await fetchCostReport(filters, controller.signal);
      if (!controller.signal.aborted) setReport(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ManagementError && error.status === 401)
        onUnauthorized();
      else
        setError(
          error instanceof ManagementError && error.status === 429
            ? "用量查询正忙或超过处理上限。请稍后重试或缩小范围。"
            : "费用分析暂不可用，请稍后重试。",
        );
    } finally {
      if (active.current === controller) {
        active.current = null;
        setLoading(false);
      }
    }
  }

  const fee = readFee(preferences.fee);
  const days = readCycle(preferences.cycleDays);
  const plan =
    report && fee && days && report.endUnixSeconds > report.startUnixSeconds
      ? planForWindow(fee, days, report.startUnixSeconds, report.endUnixSeconds)
      : null;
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
  const complete =
    totals &&
    totals.priced > 0 &&
    gaps.length === 0 &&
    !report?.archived &&
    !report?.historicalWithoutTime;
  const saving =
    complete && !scopeIsFiltered && plan !== null
      ? amount(totals.apiPicos) - plan
      : null;

  return (
    <Stack gap="sm">
      <Text size="sm">
        填写全部账号每个续费周期的费用。同期成本按当前时间范围的已过时长折算。
      </Text>
      <Group align="end">
        <TextInput
          label="套餐月费（美元）"
          size="xs"
          inputMode="decimal"
          value={preferences.fee}
          onChange={(e) => changePlan({ fee: e.currentTarget.value })}
          error={
            fee === null ? "请输入正数，最多 7 位整数和 6 位小数" : undefined
          }
        />
        <TextInput
          label="续费周期（天）"
          size="xs"
          inputMode="numeric"
          value={preferences.cycleDays}
          onChange={(e) => changePlan({ cycleDays: e.currentTarget.value })}
          error={days === null ? "请输入 1 至 31 的整数" : undefined}
        />
        <Button
          size="xs"
          variant="subtle"
          onClick={() => {
            saveComparisonPreferences();
            setPreferences(comparisonDefaults);
          }}
        >
          重置套餐偏好
        </Button>
        {loading ? (
          <Button size="xs" variant="light" onClick={cancel}>
            取消分析
          </Button>
        ) : (
          <Button size="xs" onClick={run}>
            {report ? "重新分析" : "分析用量"}
          </Button>
        )}
      </Group>
      {error && (
        <Text role="alert" c="red" size="sm">
          {error}
        </Text>
      )}
      {report && totals && (
        <>
          <Text size="sm" role="status">
            可试算 {totals.priced.toLocaleString()} /{" "}
            {totals.admitted.toLocaleString()} 条准入记录
            {" · "}长上下文 {totals.longContext.toLocaleString()}
            {" · "}标准 {totals.standard.toLocaleString()}
            {" · "}Fast {totals.fast.toLocaleString()}
            {" · "}Ultrafast {totals.ultrafast.toLocaleString()}
          </Text>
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
            </Text>
          )}
          {scopeIsFiltered && (
            <Text size="xs" c="dimmed">
              已筛选用量，套餐成本仍为全部账号同期成本。
            </Text>
          )}
          {!totals.admitted && (
            <Text size="sm">这个范围内没有可分析的准入记录。</Text>
          )}
          <SimpleGrid cols={{ base: 2, lg: 4 }}>
            {[
              ["API 等值费用", totals.priced ? money(totals.apiPicos) : "—"],
              ["同期套餐成本", plan === null ? "—" : usd.format(plan)],
              [
                saving !== null && saving < 0 ? "同期套餐多付" : "同期套餐节省",
                saving === null ? "—" : usd.format(Math.abs(saving)),
              ],
              [
                "缓存命中节省",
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
          {totals.priced > 0 && (
            <Text size="sm">
              普通输入 {money(totals.ordinaryPicos)} · 缓存读取{" "}
              {money(totals.cacheReadPicos)}
              {" · "}已观测缓存写入 {money(totals.cacheWritePicos)}
              （比普通输入多 {money(totals.cacheWritePremiumPicos)}）{" · "}输出{" "}
              {money(totals.outputPicos)}
              {" · "}写入 Token 30 分钟{" "}
              {BigInt(totals.write30mTokens).toLocaleString()} / 12 小时{" "}
              {BigInt(totals.write12hTokens).toLocaleString()}
            </Text>
          )}
          {totals.admitted > 0 && (
            <>
              <Select
                label="费用分组"
                size="xs"
                allowDeselect={false}
                value={dimension}
                data={[
                  { value: "model", label: "按模型" },
                  { value: "key", label: "按 Key" },
                ]}
                onChange={(value) =>
                  setDimension(value === "key" ? "key" : "model")
                }
              />
              <Table.ScrollContainer minWidth={580}>
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>
                        {dimension === "model" ? "模型" : "Key"}
                      </Table.Th>
                      <Table.Th>覆盖 / 准入</Table.Th>
                      <Table.Th>API 等值</Table.Th>
                      <Table.Th>缓存命中节省</Table.Th>
                      <Table.Th>缓存写入费用</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {(dimension === "model" ? report.byModel : report.byKey)
                      .slice()
                      .sort(
                        (a, b) =>
                          amount(b.totals.apiPicos) - amount(a.totals.apiPicos),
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
                          <Table.Td>
                            {totals.priced.toLocaleString()} /{" "}
                            {totals.admitted.toLocaleString()}
                          </Table.Td>
                          <Table.Td>
                            {totals.priced ? money(totals.apiPicos) : "—"}
                          </Table.Td>
                          <Table.Td>
                            {totals.priced
                              ? money(totals.cacheReadSavingsPicos)
                              : "—"}
                          </Table.Td>
                          <Table.Td>
                            {totals.priced
                              ? money(totals.cacheWritePicos)
                              : "—"}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </>
          )}
          <Text size="xs" c="dimmed">
            美元 · 费率版本 {report.priceVersion} · 仅用于比较本窗口已观测用量
          </Text>
        </>
      )}
    </Stack>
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
