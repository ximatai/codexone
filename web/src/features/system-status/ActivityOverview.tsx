import { PrivateName, usePrivacyMask } from "../../shared/privacy-mask";
import { overviewQuery } from "./overview-source";
import type { useOverviewLive } from "./useOverviewLive";
import {
  accountName,
  type AccountName,
} from "../../shared/account-presentation";
import {
  replaceEqualDeep,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import autoAnimate, { type AutoAnimationPlugin } from "@formkit/auto-animate";
import {
  Anchor,
  Badge,
  Button,
  Group,
  Paper,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { IconBolt } from "@tabler/icons-react";
import { isFastTier } from "../../shared/service-tier";
import { ErrorState } from "../../shared/ui/States";
import styles from "./overview.module.css";
import { OverviewStats, OutputRateTrend } from "./OverviewStats";
import { useManagementSession } from "../../shared/session";
import { ManagementError } from "../../shared/management";
import { localTime } from "../../shared/presentation";
import { SubscriptionComparison } from "../usage/SubscriptionComparison";
import { defaults } from "../usage/api";
import { KeyAnomalyReminders } from "./KeyAnomalyReminders";
import { KeyResults, keySummaryName } from "./KeyResults";
import { KeyUsageShare } from "../../shared/ui/KeyUsageShare";
import { businessDate } from "../../shared/business-day";
import {
  fetchDaily,
  fetchInFlight,
  fetchKeySummary,
  type KeySummaryReport,
} from "./round2-api";
import { useOverviewRefresh } from "./useOverviewRefresh";
import { queryKeys } from "../../shared/query-keys";
import { useManagedMutation } from "../../shared/useManagedMutation";
import { setFastMode } from "../key-management/api";
import { useOverviewMotion } from "../../shared/ui/ContinuousValue";
const overviewKeys = [...queryKeys.overview.all, "keys"] as const;

function mergeKeySummary(previousValue: unknown, nextValue: unknown) {
  const previous = previousValue as KeySummaryReport | undefined;
  const next = nextValue as KeySummaryReport;
  if (!previous) return next;

  // HTTP and live snapshots share the cache but can arrive out of order.
  const previousRows = new Map(previous.keys.map((row) => [row.keyID, row]));
  return replaceEqualDeep(previous, {
    ...next,
    keys: next.keys.map((row) => {
      const current = previousRows.get(row.keyID);
      if (current?.revision != null && current.revision > (row.revision ?? 0)) {
        return {
          ...row,
          revision: current.revision,
          fastMode: current.fastMode,
        };
      }
      return row;
    }),
  });
}

const animateRequestCard: AutoAnimationPlugin = (element, action) => {
  if (action === "add") {
    return new KeyframeEffect(
      element,
      [
        { transform: "translateY(8px)", opacity: 0 },
        { transform: "translateY(0)", opacity: 1 },
      ],
      { duration: 180, easing: "ease-out" },
    );
  }
  if (action === "remove") {
    element.setAttribute("inert", "");
    element.setAttribute("aria-hidden", "true");
    return new KeyframeEffect(
      element,
      [
        { transform: "translateY(0)", opacity: 1 },
        { transform: "translateY(-8px)", opacity: 0 },
      ],
      { duration: 150, easing: "ease-in" },
    );
  }
  return new KeyframeEffect(element, [], 0);
};
const reasoningLabels: Record<string, string> = {
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  disabled: "Persistent",
};
const outputRateFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 0,
});
function Elapsed({
  seconds,
  sampledAt,
  running = true,
}: {
  seconds: number | null | undefined;
  sampledAt: number;
  running?: boolean;
}) {
  const [basis, setBasis] = useState(() => ({
    sampledAt,
    at: performance.now(),
  }));
  const [now, setNow] = useState(() => performance.now());
  if (basis.sampledAt !== sampledAt)
    setBasis({ sampledAt, at: performance.now() });
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(performance.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const duration =
    seconds == null
      ? null
      : String(
          Math.floor(
            seconds + (running ? Math.max(0, now - basis.at) / 1000 : 0),
          ),
        );
  return (
    <span key={duration?.length} style={{ fontVariantNumeric: "tabular-nums" }}>
      {duration === null ? "耗时未知" : `${duration} 秒`}
    </span>
  );
}
import { ServiceSummary, type PoolStatus } from "./ServiceSummary";
export function ActivityOverview({
  refresh,
  extraQueries = [],
  sidebar,
  accounts = [],
  pool,
  live,
}: {
  live?: ReturnType<typeof useOverviewLive>;
  refresh?: ReturnType<typeof useOverviewRefresh>;
  extraQueries?: {
    source: string;
    isError: boolean;
    dataUpdatedAt: number;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  }[];
  sidebar?: ReactNode;
  pool?: PoolStatus;
  accounts?: readonly AccountName[];
}) {
  const owner = useManagementSession();
  const queryClient = useQueryClient();
  const localRefresh = useOverviewRefresh();
  const motion = useOverviewMotion();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now() / 1000);
    }, 15000);
    return () => window.clearInterval(timer);
  }, []);
  const attachRequestGrid = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const animation = autoAnimate(node, animateRequestCard);
    return () => {
      animation.destroy?.();
      // Destroy cancels exits without removing the detached cards it reinserted.
      node
        .querySelectorAll(":scope > [inert]")
        .forEach((card) => card.remove());
    };
  }, []);
  const masked = usePrivacyMask();
  const control = refresh ?? localRefresh;
  const options = {
    enabled: !!owner.session,
    refetchInterval: control.interval,
    // Returning to the tab refetches only snapshots older than one refresh period.
    refetchOnWindowFocus: control.active && live?.mode !== "live",
    refetchOnReconnect: control.active && live?.mode !== "live",
    staleTime: 15000,
  };
  const daily = overviewQuery(
    useQuery({
      queryKey: ["overview", "daily"],
      queryFn: ({ signal }) => fetchDaily(signal),
      ...options,
    }),
    live?.sources.daily,
  );
  const flight = overviewQuery(
    useQuery({
      queryKey: ["overview", "in-flight"],
      queryFn: ({ signal }) => fetchInFlight(signal),
      ...options,
    }),
    live?.sources.inFlight,
  );
  // All overview snapshots share the same pause and refresh cadence.
  const keySummary = overviewQuery(
    useQuery({
      queryKey: overviewKeys,
      queryFn: ({ signal }) => fetchKeySummary(signal),
      structuralSharing: mergeKeySummary,
      ...options,
    }),
    live?.sources.keys,
  );
  const refreshKeys = async () => {
    const result = await keySummary.refetch();
    return result.isSuccess;
  };
  const fastMode = useManagedMutation({
    scope: "keys",
    invalidate: [queryKeys.keys.all, overviewKeys],
    refresh: refreshKeys,
  });
  const keysLocked = owner.locked("keys");
  const queries = [daily, flight, keySummary];
  const allQueries = [
    ...queries.map((query, index) => ({
      ...query,
      source: ["运营指标", "进行中请求", "今日 Key 汇总"][index],
    })),
    ...extraQueries,
  ];
  const unauthorized = queries.some(
    (q) => q.error instanceof ManagementError && q.error.status === 401,
  );
  useEffect(() => {
    if (unauthorized) owner.invalidate();
  }, [unauthorized, owner]);
  if (!owner.session) return null;
  const failedSources = allQueries.filter((query) => query.isError);
  const readFailure = failedSources.length
    ? `读取失败 · ${failedSources
        .map(
          (query) =>
            `${query.source}${query.dataUpdatedAt ? `（上次更新 ${localTime(query.dataUpdatedAt / 1000)}）` : "（无数据）"}`,
        )
        .join("、")}`
    : "";
  const retrySources = () => {
    if (live?.mode === "live") {
      live.retry();
      return;
    }
    for (const query of failedSources) void query.refetch();
  };

  const connectionNotice = live ? (
    <div
      className={styles.connectionNotice}
      aria-label="概览连接状态"
      data-live-mode={live.mode}
      data-live-failure={live.failure || undefined}
      hidden={!readFailure && !live.stale.length && !live.overflow}
    >
      {readFailure ? (
        <Group gap={4} align="flex-start" wrap="nowrap">
          <Text
            size="xs"
            c="red"
            role="alert"
            className={styles.connectionNoticeText}
          >
            {readFailure}
          </Text>
          <Button variant="subtle" size="xs" onClick={retrySources}>
            重试
          </Button>
        </Group>
      ) : (
        !!live.stale.length && (
          <Text size="xs" c="var(--mantine-color-orange-light-color)">
            {live.stale.length} 项数据待更新
          </Text>
        )
      )}
      {!!live.overflow && (
        <Text size="xs" c="dimmed">
          另有 {live.overflow} 条活动，请到用量页查看。
        </Text>
      )}
    </div>
  ) : failedSources.length > 0 ? (
    <ErrorState retry={retrySources}>{readFailure}</ErrorState>
  ) : null;

  const keyReport = keySummary.data;
  const oldWindow =
    !!keyReport &&
    (now < keyReport.startUnixSeconds || now >= keyReport.endUnixSeconds);
  const keyUsage = (keyReport?.keys ?? [])
    .filter((row) => row.admitted > 0)
    .map((row) => {
      const breakdown = row.tokenBreakdown;
      const hasDirection =
        breakdown?.input != null || breakdown?.output != null;
      return {
        keyID: row.keyID,
        name: keySummaryName(row),
        incomplete: row.tokenUsageIncomplete === true,
        tokens:
          breakdown && hasDirection
            ? BigInt(breakdown.input ?? 0) + BigInt(breakdown.output ?? 0)
            : breakdown || row.tokens == null
              ? null
              : BigInt(row.tokens),
      };
    });
  const outputRate = live?.requestOutputRateMedian;
  const outputRateLabel =
    outputRate == null ? null : outputRateFormat.format(outputRate);
  const animateCards =
    motion &&
    typeof KeyframeEffect === "function" &&
    typeof Animation === "function";
  return (
    <Stack
      aria-label="请求即时概览"
      className={styles.overview}
      gap="var(--overview-gap)"
    >
      {pool && (
        <ServiceSummary
          pool={pool}
          today={daily.isError ? undefined : daily.data?.buckets.at(-1)}
          latency={daily.isError ? undefined : daily.data?.lastDayFirstToken}
          active={flight.isError ? undefined : flight.data?.length}
        />
      )}
      <div className={sidebar ? styles.content : undefined}>
        <Stack className={styles.main} gap="var(--overview-gap)">
          {daily.isError && !daily.data ? (
            <Text size="sm" c="dimmed">
              指标读取失败
            </Text>
          ) : (
            <OverviewStats
              buckets={daily.data?.buckets ?? []}
              timezone={daily.data?.timezone}
              offsetMinutes={daily.data?.businessDay.offsetMinutes}
              loading={daily.isPending}
            />
          )}
          {keyReport && !oldWindow && !keySummary.isError && !masked && (
            <SubscriptionComparison
              compact
              filters={{
                ...defaults(keyReport.businessDay.offsetMinutes),
                offsetMinutes: keyReport.businessDay.offsetMinutes,
                window: {
                  start: keyReport.startUnixSeconds - 6 * 86400,
                  end: keyReport.endUnixSeconds,
                },
              }}
              labels={
                new Map(
                  keyReport.keys.map((row) => [row.keyID, keySummaryName(row)]),
                )
              }
              onUnauthorized={owner.invalidate}
            />
          )}
          <div className={styles.usageCharts}>
            <KeyUsageShare
              compact
              title={oldWindow ? "Key 用量占比" : "今日 Key 用量占比"}
              caption={
                keyReport
                  ? `输入 + 输出 Token · ${oldWindow ? "旧业务日快照 · " : ""}${businessDate(keyReport.startUnixSeconds, keyReport.businessDay.offsetMinutes)}`
                  : "输入 + 输出 Token"
              }
              emptyMessage={
                keySummary.isPending
                  ? "读取中…"
                  : keySummary.isError && !keyReport
                    ? "暂无可用的 Key 用量快照"
                    : oldWindow
                      ? "该业务日暂无活跃 Key"
                      : "今日暂无活跃 Key"
              }
              usage={keyUsage}
            />
            <OutputRateTrend history={live?.requestOutputRateByHour} />
          </div>
          <Paper withBorder p="md">
            <Title order={3} size="h5" mb="xs" className={styles.requestTitle}>
              <span>进行中请求</span>
              {outputRateLabel !== null && (
                <Text
                  component="span"
                  size="xs"
                  c="dimmed"
                  className={styles.requestRate}
                  title="近 60 秒完成结算的请求速率中位数，包含首输出前的等待。"
                >
                  <span key={outputRateLabel}>
                    {" "}
                    · {outputRateLabel} Token/s
                  </span>
                </Text>
              )}
            </Title>
            {live?.flightUnconfirmed && (
              <Text
                size="xs"
                c="var(--mantine-color-orange-light-color)"
                role="status"
              >
                正在核对请求，显示上次状态。
              </Text>
            )}
            {flight.isError && !flight.data ? (
              <Text size="sm" c="dimmed" className={styles.requestEmpty}>
                在途请求读取失败
              </Text>
            ) : flight.isPending || !flight.data?.length ? (
              <Text size="sm" c="dimmed" className={styles.requestEmpty}>
                {flight.isPending ? "读取中…" : "暂无进行中请求"}
              </Text>
            ) : null}
            <div
              ref={animateCards && !masked ? attachRequestGrid : undefined}
              className={styles.requestGrid}
              aria-label={flight.data?.length ? "在途请求卡片" : undefined}
            >
              {[...(flight.data ?? [])]
                .sort(
                  (a, b) =>
                    (a.startedAtUnixSeconds ?? Number.MAX_SAFE_INTEGER) -
                      (b.startedAtUnixSeconds ?? Number.MAX_SAFE_INTEGER) ||
                    a.id.localeCompare(b.id),
                )
                .map((row) => {
                  const name =
                    row.displayName ??
                    (row.principal?.startsWith("legacy-p-")
                      ? null
                      : row.principal) ??
                    "未命名 Key";
                  const account = row.accountID
                    ? accountName(
                        row.accountID,
                        accounts,
                        row.accountDisplayName,
                      )
                    : null;
                  return (
                    <Paper
                      key={row.id}
                      withBorder
                      p="xs"
                      className={styles.requestCard}
                    >
                      <Group justify="space-between" wrap="nowrap" gap={4}>
                        <Text
                          size="sm"
                          fw={600}
                          truncate
                          title={masked ? undefined : name}
                        >
                          <PrivateName>{name}</PrivateName>
                        </Text>
                        <Text size="xs" className={styles.requestDuration}>
                          <Elapsed
                            seconds={row.elapsedSeconds}
                            sampledAt={flight.dataUpdatedAt}
                            running={
                              control.active &&
                              !flight.isError &&
                              !live?.flightUnconfirmed &&
                              (!live ||
                                !live.stale.some(
                                  ([source]) => source === "inFlight",
                                ))
                            }
                          />
                        </Text>
                      </Group>
                      <Group wrap="nowrap" gap={5}>
                        <Text size="xs" truncate title={row.model ?? undefined}>
                          {row.model ?? "模型未知"}
                        </Text>
                        {isFastTier(row.serviceTier) && (
                          <Text
                            component="span"
                            c="yellow.8"
                            title="已请求 Fast"
                          >
                            <IconBolt
                              size={14}
                              role="img"
                              aria-label="已请求 Fast"
                            />
                          </Text>
                        )}
                        {row.reasoningEffort && (
                          <Badge
                            size="xs"
                            color="gray"
                            variant="light"
                            className={styles.requestEffort}
                            title={`推理强度：${reasoningLabels[row.reasoningEffort] ?? row.reasoningEffort}`}
                          >
                            {reasoningLabels[row.reasoningEffort] ??
                              row.reasoningEffort}
                          </Badge>
                        )}
                      </Group>
                      <Group
                        justify="space-between"
                        wrap="nowrap"
                        gap={4}
                        className={styles.requestFooter}
                      >
                        {row.accountID ? (
                          <Anchor
                            component={Link}
                            to={`/?account=${encodeURIComponent(row.accountID)}`}
                            size="xs"
                            truncate
                            title={masked ? undefined : (account ?? undefined)}
                          >
                            <PrivateName>{account}</PrivateName>
                          </Anchor>
                        ) : (
                          <Text size="xs" c="dimmed">
                            账号未知
                          </Text>
                        )}
                        <Badge
                          size="xs"
                          variant="light"
                          className={styles.requestElapsed}
                          color={
                            row.hasFirstEvent == null
                              ? "gray"
                              : row.hasFirstEvent
                                ? "teal"
                                : "orange"
                          }
                          title="首事件是首个上游协议事件，不代表输出完成"
                        >
                          {row.hasFirstEvent == null
                            ? "未观测"
                            : row.hasFirstEvent
                              ? "响应中"
                              : "等待响应"}
                        </Badge>
                      </Group>
                    </Paper>
                  );
                })}
            </div>
          </Paper>
          <KeyResults
            query={keySummary}
            oldWindow={oldWindow}
            fastMode={{
              disabled:
                keysLocked || fastMode.busy || keySummary.isError || oldWindow,
              reconcile:
                keysLocked && !fastMode.busy
                  ? async () => {
                      if (await refreshKeys()) owner.lock("keys", false);
                    }
                  : undefined,
              change: (keyID, revision, enabled) => {
                void fastMode.run(
                  async (csrf, signal) => {
                    const updated = await setFastMode(
                      { id: keyID, revision },
                      enabled,
                      csrf,
                      signal,
                    );
                    if (signal.aborted) return;
                    await queryClient.cancelQueries({
                      queryKey: overviewKeys,
                      exact: true,
                    });
                    if (signal.aborted) return;
                    queryClient.setQueryData<KeySummaryReport>(
                      overviewKeys,
                      (report) =>
                        report && {
                          ...report,
                          keys: report.keys.map((row) =>
                            row.keyID === updated.id
                              ? {
                                  ...row,
                                  revision: updated.revision,
                                  fastMode: updated.fastMode,
                                }
                              : row,
                          ),
                        },
                    );
                  },
                  enabled ? "Fast 已开启。" : "Fast 已关闭。",
                );
              },
            }}
          />
          {!masked &&
            control.active &&
            keyReport &&
            !oldWindow &&
            !keySummary.isError && (
              <KeyAnomalyReminders
                key={keyReport.startUnixSeconds}
                report={keyReport}
                sampledAt={keySummary.dataUpdatedAt / 1000}
                now={Date.now() / 1000}
              />
            )}
        </Stack>
        {sidebar && (
          <aside className={styles.sidebar} aria-label="订阅额度与系统状态">
            {sidebar}
            {connectionNotice}
          </aside>
        )}
      </div>
      {!sidebar && connectionNotice}
    </Stack>
  );
}
