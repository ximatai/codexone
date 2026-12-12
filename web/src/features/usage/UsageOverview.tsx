import { accountName } from "../../shared/account-presentation";
import { clients, transports, faults } from "./diagnosis";
import { Breakdown } from "./Breakdown";
import { CsvExport } from "./CsvExport";
import { PrivateName, usePrivacyMask } from "../../shared/privacy-mask";
import { businessDate, timezone } from "../../shared/business-day";
import { isUTCDateInput } from "../../shared/date-input";
import { DateInput } from "@mantine/dates";
import { PerformanceComparison } from "./PerformanceComparison";
import { UsageDisclosure } from "./UsageDisclosure";
import { fetchAccounts } from "../account-management/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorState, LoadingState } from "../../shared/ui/States";
import { UsageDetail } from "./UsageDetail";
import styles from "./usage.module.css";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { ManagementError } from "../../shared/management";
import * as api from "./api";
import { KeyLimitsSummary } from "../key-management/KeyLimitsSummary";
import {
  Button,
  Checkbox,
  Collapse,
  Group,
  SegmentedControl,
  Select,
  Autocomplete,
  Paper,
  Popover,
  Stack,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { IconChevronDown, IconInfoCircle } from "@tabler/icons-react";
import {
  failures,
  modes,
  states,
  terms,
  money,
  localTime,
} from "../../shared/presentation";
import { UsageTrend } from "./UsageTrend";
import { KeyUsageShare } from "../../shared/ui/KeyUsageShare";
import { UsageRequests } from "./UsageRequests";
import { UsageEvidence, UsageSummary } from "./UsageSummary";
import { rejectionReason, utc } from "./format";

// Keep the calendars below the fields so they cannot cover the range toggle.
const datePopoverProps = { middlewares: { flip: false } };

const allKeysLabel = "全部 Key";

function usageKeyLabels(ids: string[], options: api.UsageOptions) {
  const keys = new Map(options.keyOptions?.map((key) => [key.id, key]));
  const entries = ids.map((id) => {
    const key = keys.get(id);
    const name =
      id === "internal:quota-priming"
        ? "自动预热（系统）"
        : (key?.displayName ?? key?.principal ?? `主体未记录 · ${id}`);
    return {
      id,
      name,
      principal: key?.principal,
      status: key?.archived ? " · 已归档" : "",
    };
  });
  function countLabels(labels: string[]) {
    const counts = new Map([[allKeysLabel, 1]]);
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    return counts;
  }
  const names = countLabels(entries.map(({ name, status }) => name + status));
  const qualified = entries.map(({ name, principal, status }) =>
    (names.get(name + status) ?? 0) > 1 && principal && principal !== name
      ? `${name} · ${principal}`
      : name,
  );
  const counts = countLabels(
    entries.map(({ status }, index) => qualified[index] + status),
  );
  const used = new Set(counts.keys());
  return new Map(
    entries.map(({ id, status }, index) => {
      const name = qualified[index];
      let label = name + status;
      if ((counts.get(label) ?? 0) > 1) {
        label = `${name} · ${id}${status}`;
        for (let suffix = 2; used.has(label); suffix++)
          label = `${name} · ${id} (${suffix})${status}`;
        used.add(label);
      }
      return [id, label];
    }),
  );
}

export interface UsageNavigation {
  history: (string | null)[];
  page: number;
  window: api.UsageFilters["window"];
  scroll: number;
  rejectionOrigin?: RejectionOrigin;
}
type RejectionOrigin = {
  filters: api.UsageFilters;
  navigation: UsageNavigation;
};
type ReadPosition = {
  window: api.UsageFilters["window"];
  scroll?: number;
  rejectionOrigin?: RejectionOrigin;
};
export function usageNavigationKey(filters: api.UsageFilters, page: number) {
  const ordered = Object.fromEntries(
    Object.entries({ ...filters, offsetMinutes: undefined }).sort(([a], [b]) =>
      a.localeCompare(b),
    ),
  );
  return `usage:${JSON.stringify(ordered)}:page:${page}`;
}
export const views = {
  usage: "用量分析",
  performance: "性能分析",
  records: "请求记录",
  faults: "故障分析",
} as const;
export type UsageView = keyof typeof views;
export function UsageOverview({
  selection,
  paused,
  onUnauthorized,
  initialFilters,
  onApplied,
  view: controlledView,
  onView,
  requestedPage = 0,
  navigationStore,
  restoreView = true,
}: {
  selection: { keyID: string; sequence: number } | null;
  paused: boolean;
  onUnauthorized: () => void;
  initialFilters?: api.UsageFilters;
  view?: UsageView;
  onView?: (value: UsageView) => void;
  onApplied?: (filters: api.UsageFilters, navigation?: UsageNavigation) => void;
  requestedPage?: number;
  navigationStore?: Map<string, unknown>;
  restoreView?: boolean;
}) {
  const masked = usePrivacyMask();
  const [localView, setLocalView] = useState<UsageView>("usage");
  const view = controlledView ?? localView;
  const switchView = (value: UsageView) => {
    setLocalView(value);
    onView?.(value);
  };
  const queryClient = useQueryClient();
  const accounts = useQuery({
    queryKey: ["accounts", "names"],
    queryFn: ({ signal }) => fetchAccounts(signal),
    staleTime: 15000,
  });
  useEffect(() => {
    if (
      accounts.error instanceof ManagementError &&
      accounts.error.status === 401
    )
      onUnauthorized();
  }, [accounts.error, onUnauthorized]);
  const queryWindow = useRef<api.UsageFilters["window"]>(undefined);
  const requestsHeading = useRef<HTMLHeadingElement>(null);
  const activeNavigation = useRef<UsageNavigation | null>(null);
  const restoringNavigation = useRef(false);
  const [navigationNotice, setNavigationNotice] = useState("");
  useEffect(() => {
    const remember = () => {
      if (activeNavigation.current && !restoringNavigation.current)
        activeNavigation.current.scroll = window.scrollY;
    };
    window.addEventListener("scroll", remember);
    return () => window.removeEventListener("scroll", remember);
  }, []);
  const [detail, setDetail] = useState<api.UsageReport["rows"][number] | null>(
    null,
  );
  const [draft, setDraft] = useState<api.UsageFilters>(
    () =>
      initialFilters ?? {
        ...api.defaults(),
        start: "",
        end: "",
        key: selection?.keyID ?? "",
      },
  );
  const [applied, setApplied] = useState<api.UsageFilters | null>(null);
  const [options, setOptions] = useState<api.UsageOptions>({
    keys: [],
    models: [],
    failures: [],
  });
  const [customRange, setCustomRange] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedID = useId();
  const [invalidDates, setInvalidDates] = useState({
    start: false,
    end: false,
  });
  const [policyRead, setPolicyRead] = useState(0);
  const [readAt, setReadAt] = useState<number | null>(null);
  const failedPage = useRef<{
    filters: api.UsageFilters;
    cursors: (string | null)[];
    index: number;
    restore: boolean;
    position?: ReadPosition;
  } | null>(null);
  const [report, setReport] = useState<api.UsageReport | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [stale, setStale] = useState(false);
  const [history, setHistory] = useState<(string | null)[]>([null]),
    [page, setPage] = useState(0);
  const controller = useRef<AbortController | null>(null),
    epoch = useRef(0),
    heading = useRef<HTMLHeadingElement>(null);
  const pendingPosition = useRef<{
    version: number;
    scroll: number | null;
    report: api.UsageReport;
  } | null>(null);
  // A frame can run before React commits a concurrent report render. Position
  // only after its rows exist, otherwise the loading layout clamps POP to zero.
  useLayoutEffect(() => {
    const pending = pendingPosition.current;
    if (
      !pending ||
      pending.version !== epoch.current ||
      pending.report !== report
    )
      return;
    pendingPosition.current = null;
    if (pending.scroll !== null) {
      window.scrollTo?.(0, pending.scroll);
      restoringNavigation.current = false;
    } else {
      requestsHeading.current?.scrollIntoView?.({ block: "start" });
      requestsHeading.current?.focus({ preventScroll: true });
    }
  });
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const lastApplied = useRef(applied);
  lastApplied.current = applied;
  const lastDraft = useRef(draft);
  lastDraft.current = draft;
  const initial = useRef(initialFilters);
  initial.current = initialFilters;
  const filterIdentity = JSON.stringify(initialFilters);
  // The view this owner last reported through onApplied. Its URL echo must not
  // retire a newer read the user started meanwhile (for example the next page).
  const appliedEcho = useRef<string | null>(null);
  useEffect(
    () => () => {
      // Unmount retires whichever read is current; route echoes do not.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++epoch.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      controller.current?.abort();
    },
    [],
  );
  async function load(
    filters: api.UsageFilters,
    cursors: (string | null)[] = [null],
    index = 0,
    restore = false,
    pagination = false,
    position?: ReadPosition,
  ) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const version = ++epoch.current;
    // Capture before the read: route/layout scroll events during a slow restore
    // must not replace the saved position with the temporary loading position.
    const restoreScroll =
      position?.scroll ?? activeNavigation.current?.scroll ?? 0;
    restoringNavigation.current = restore;
    setBusy(true);
    setError("");
    failedPage.current = null;
    try {
      const nextOptions = await api.fetchUsageOptions(abort.signal);
      if (version !== epoch.current || abort.signal.aborted) return;
      const offsetMinutes = nextOptions.businessDay?.offsetMinutes ?? 0;
      setOptions(nextOptions);
      filters = {
        ...filters,
        offsetMinutes,
        start: filters.start || api.defaults(offsetMinutes).start,
        end: filters.end || api.defaults(offsetMinutes).end,
      };
      setDraft(filters);
      const parameters = api.usageParameters(
        {
          ...filters,
          window:
            position?.window ??
            (cursors.length > 1 || restore ? queryWindow.current : undefined),
        },
        cursors[index],
      );
      const requestFilters = {
        ...filters,
        window: {
          start: Number(parameters.get("start")),
          end: Number(parameters.get("end")),
        },
      };
      const next = await queryClient.fetchQuery({
        queryKey: ["usage", requestFilters, cursors[index]],
        queryFn: ({ signal }) =>
          api.fetchUsage(
            requestFilters,
            cursors[index],
            AbortSignal.any([signal, abort.signal]),
          ),
        staleTime: 0,
        gcTime: 0,
      });
      if (version !== epoch.current || abort.signal.aborted) return;
      queryWindow.current = requestFilters.window;
      pendingPosition.current =
        restore || index !== page || position !== undefined
          ? { version, report: next, scroll: restore ? restoreScroll : null }
          : null;
      setReport(next);
      setReadAt(Date.now());
      setPolicyRead((value) => value + 1);
      setApplied({ ...filters });
      const navigation: UsageNavigation = {
        history: cursors,
        page: index,
        window: requestFilters.window,
        scroll: restore ? restoreScroll : 0,
        rejectionOrigin: filters.rejectionGroup
          ? (position?.rejectionOrigin ??
            activeNavigation.current?.rejectionOrigin)
          : undefined,
      };
      activeNavigation.current = navigation;
      appliedEcho.current = usageNavigationKey(filters, index);
      onApplied?.(filters, navigation);
      setHistory(cursors);
      setPage(index);
      setStale(false);
    } catch (cause) {
      if (version !== epoch.current || abort.signal.aborted) return;
      if (cause instanceof ManagementError && cause.status === 401) {
        setReport(null);
        setDetail(null);
        setOptions({ keys: [], models: [], failures: [] });
        unauthorized.current();
      } else {
        if (
          restore &&
          index > 0 &&
          cause instanceof ManagementError &&
          cause.status === 400
        ) {
          setNavigationNotice(
            "原分页已失效，已返回请求明细第一页，请重新核对记录。",
          );
          void load(filters, [null], 0, false, false, position);
          return;
        }
        setStale(true);
        if (pagination || restore || position)
          failedPage.current = { filters, cursors, index, restore, position };
        setError(
          cause instanceof ManagementError && cause.status === 400
            ? "请检查业务日日期与筛选条件，范围最多 31 天。"
            : cause instanceof ManagementError && cause.status === 404
              ? "用量查询尚未开启。"
              : "查询失败或繁忙。可缩小区间后重试。",
        );
      }
    } finally {
      if (version === epoch.current && !abort.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (paused) {
      ++epoch.current;
      controller.current?.abort();
      setBusy(false);
      return;
    }
    const next =
      initial.current ??
      (selection
        ? { ...lastDraft.current, key: selection.keyID }
        : (lastApplied.current ?? lastDraft.current));
    if (initial.current) {
      const identity = usageNavigationKey(next, requestedPage);
      const echo = appliedEcho.current === identity;
      appliedEcho.current = null;
      if (
        lastApplied.current !== null &&
        usageNavigationKey(lastApplied.current, requestedPage) ===
          usageNavigationKey(next, requestedPage) &&
        requestedPage === page
      ) {
        // Navigation back to the shown view supersedes an in-flight read; the
        // echo of our own report leaves a newer user read running.
        if (!echo) {
          ++epoch.current;
          controller.current?.abort();
          setBusy(false);
          setDraft(next);
        }
        return;
      }
    }
    setDraft(next);
    const saved = restoreView
      ? (navigationStore?.get(usageNavigationKey(next, requestedPage)) as
          UsageNavigation | undefined)
      : undefined;
    if (
      saved &&
      saved.page === requestedPage &&
      requestedPage < saved.history.length
    ) {
      queryWindow.current = saved.window;
      activeNavigation.current = { ...saved };
      void load(next, saved.history, requestedPage, true);
    } else {
      activeNavigation.current = null;
      window.scrollTo?.(0, 0);
      if (requestedPage > 0)
        setNavigationNotice("原分页信息不可用，已返回请求明细第一页。");
      void load(next);
    }
    if (selection) heading.current?.scrollIntoView?.({ block: "start" });
    // A replacing read aborts its predecessor in load(); unmount is owned above.
    // The parent owns authentication; this effect owns the read-only view's requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, paused, filterIdentity, requestedPage, restoreView]);
  function drillIntoRejections(group: string) {
    if (!applied || !activeNavigation.current) return;
    const navigation = { ...activeNavigation.current, scroll: window.scrollY };

    void load({ ...applied, rejectionGroup: group }, [null], 0, false, false, {
      window: navigation.window,
      rejectionOrigin: { filters: applied, navigation },
    });
  }

  function clearRejectionGroup() {
    if (!applied) return;
    const { rejectionGroup: _, ...filters } = applied;
    const saved = activeNavigation.current?.rejectionOrigin;
    if (
      saved &&
      usageNavigationKey(saved.filters, 0) === usageNavigationKey(filters, 0)
    ) {
      void load(
        saved.filters,
        saved.navigation.history,
        saved.navigation.page,
        true,
        false,
        { window: saved.navigation.window, scroll: saved.navigation.scroll },
      );
    } else {
      void load(filters, [null], 0, false, false, {
        window: queryWindow.current,
      });
    }
  }

  function update(
    name: keyof api.UsageFilters,
    value: string | boolean | undefined,
  ) {
    setDraft((previous) => ({
      ...previous,
      [name]: value,
      ...(name === "rejectedOnly" && !value
        ? { rejectionGroup: undefined }
        : {}),
      ...(["start", "end"].includes(name) ? { range: undefined } : {}),
    }));
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || paused) return;
    if (invalidDates.start || invalidDates.end) {
      setCustomRange(true);
      return;
    }
    void load({ ...draft });
  }
  const now = Date.now() / 1000;
  const offsetMinutes = options.businessDay?.offsetMinutes;
  const dateTimezone = timezone(offsetMinutes);
  const currentPreset =
    applied?.range === "24h"
      ? "24h"
      : [1, 7, 30].find(
          (days) =>
            applied?.end === businessDate(now, offsetMinutes) &&
            applied?.start ===
              businessDate(now - (days - 1) * 86400, offsetMinutes),
        );
  if (paused)
    return (
      <section>
        <p role="status">管理操作进行中，用量查询暂缓。</p>
      </section>
    );
  const keyIDs = [...new Set([...options.keys, draft.key].filter(Boolean))];
  const keyTokens = applied?.key ? undefined : report?.keyTokens;
  const labels = usageKeyLabels(
    [
      ...new Set(
        [
          ...keyIDs,
          applied?.key ?? "",
          ...(keyTokens?.map((row) => row.keyID) ?? []),
        ].filter(Boolean),
      ),
    ],
    options,
  );
  const scope =
    applied && report && !busy && !stale
      ? {
          ...applied,
          window: {
            start: report.startUnixSeconds,
            end: report.endUnixSeconds,
          },
        }
      : null;
  function drill(by: api.Dimension, name: string, onlyErrors: boolean) {
    if (!scope || !applied) return;
    const updated = {
      ...applied,
      [by]: name,
      failedOnly: onlyErrors || applied.failedOnly,
    };
    switchView("records");
    void load(updated, [null], 0, false, false, { window: scope.window });
  }
  const records =
    view === "records" || view === "usage" || applied?.rejectedOnly;
  const archivedKeyIDs = new Set(
    options.keyOptions?.filter((key) => key.archived).map((key) => key.id),
  );

  return (
    <Paper
      withBorder
      p="md"
      radius="md"
      className={styles.workspace}
      component="section"
      aria-labelledby="usage-heading"
    >
      <Title
        order={2}
        id="usage-heading"
        ref={heading}
        className={initialFilters ? "visually-hidden" : undefined}
      >
        用量与请求诊断
      </Title>
      <SegmentedControl
        fullWidth
        mb="md"
        size="sm"
        value={view}
        onChange={(value) => switchView(value as UsageView)}
        data={Object.entries(views).map(([value, label]) => ({ value, label }))}
      />
      <Group mb="sm">
        {(["24h", 1, 7, 30] as const).map((preset) => (
          <Button
            key={preset}
            variant={currentPreset === preset ? "filled" : "default"}
            aria-pressed={currentPreset === preset}
            disabled={busy}
            onClick={() => {
              const now = Date.now() / 1000;
              const days = preset === "24h" ? 1 : preset;
              const next: api.UsageFilters = {
                ...draft,
                range: preset === "24h" ? preset : undefined,
                start: businessDate(now - (days - 1) * 86400, offsetMinutes),
                end: businessDate(now, offsetMinutes),
              };
              setDraft(next);
              setInvalidDates({ start: false, end: false });
              void load(next);
            }}
          >
            {preset === "24h"
              ? "最近 24 小时"
              : preset === 1
                ? "今日"
                : `最近 ${preset} 天`}
          </Button>
        ))}
        <Button
          variant={!currentPreset ? "filled" : "default"}
          aria-pressed={!currentPreset}
          onClick={() => setCustomRange((value) => !value)}
          aria-expanded={customRange}
        >
          自定义
        </Button>
      </Group>
      <form onSubmit={submit}>
        <div className={styles.filters}>
          <Select
            label="Key 主体"
            value={draft.key}
            disabled={busy}
            onChange={(value) => update("key", value ?? "")}
            allowDeselect={false}
            data={[
              { value: "", label: allKeysLabel },
              ...keyIDs.map((id, index) => ({
                value: id,
                label: masked
                  ? `已隐藏 Key ${index + 1}${archivedKeyIDs.has(id) ? " · 已归档" : ""}`
                  : (labels.get(id) ?? id),
              })),
            ]}
          />
          <Autocomplete
            label="模型"
            data={options.models}
            value={draft.model}
            maxLength={128}
            placeholder="全部模型"
            disabled={busy}
            onChange={(value) => update("model", value)}
          />
          <TextInput
            label="推理强度"
            placeholder="全部强度"
            maxLength={32}
            value={draft.reasoningEffort ?? ""}
            disabled={busy}
            onChange={(e) => update("reasoningEffort", e.currentTarget.value)}
          />
          <Group className={styles.filterActions}>
            <Checkbox
              label="仅异常结果"
              checked={draft.failedOnly}
              disabled={busy}
              onChange={(e) => update("failedOnly", e.currentTarget.checked)}
            />
            <Checkbox
              label="仅准入前拒绝"
              checked={draft.rejectedOnly ?? false}
              disabled={busy}
              onChange={(e) =>
                update("rejectedOnly", e.currentTarget.checked || undefined)
              }
            />
            <Button type="submit" disabled={busy}>
              {busy ? "正在查询…" : "查询用量"}
            </Button>
          </Group>
        </div>
        {customRange && (
          <div className={styles.dateFilters}>
            <DateInput
              label={`起始日（${dateTimezone}）`}
              aria-label={`起始日（${dateTimezone}）`}
              value={draft.start || null}
              dateParser={(value) => (isUTCDateInput(value) ? value : null)}
              error={
                invalidDates.start ? "请输入有效日期（YYYY-MM-DD）" : undefined
              }
              onInputCapture={(event) => {
                const invalid = !isUTCDateInput(event.currentTarget.value);
                setInvalidDates((previous) => ({
                  ...previous,
                  start: invalid,
                }));
              }}
              locale="zh-cn"
              valueFormat="YYYY-MM-DD"
              getDayProps={(day) => ({ "aria-label": day })}
              popoverProps={datePopoverProps}
              fixOnBlur={false}
              disabled={busy}
              required
              onChange={(value) => {
                update("start", value ?? "");
                setInvalidDates((previous) => ({ ...previous, start: false }));
              }}
            />
            <DateInput
              label={`结束日（${dateTimezone}）`}
              aria-label={`结束日（${dateTimezone}）`}
              value={draft.end || null}
              dateParser={(value) => (isUTCDateInput(value) ? value : null)}
              error={
                invalidDates.end ? "请输入有效日期（YYYY-MM-DD）" : undefined
              }
              onInputCapture={(event) => {
                const invalid = !isUTCDateInput(event.currentTarget.value);
                setInvalidDates((previous) => ({ ...previous, end: invalid }));
              }}
              locale="zh-cn"
              valueFormat="YYYY-MM-DD"
              getDayProps={(day) => ({ "aria-label": day })}
              popoverProps={datePopoverProps}
              fixOnBlur={false}
              disabled={busy}
              required
              onChange={(value) => {
                update("end", value ?? "");
                setInvalidDates((previous) => ({ ...previous, end: false }));
              }}
            />
          </div>
        )}
        <div className={styles.filterBar}>
          <Button
            type="button"
            variant="subtle"
            size="compact-sm"
            aria-expanded={advancedOpen}
            aria-controls={advancedID}
            rightSection={
              <IconChevronDown
                aria-hidden="true"
                size={14}
                className={styles.filterChevron}
              />
            }
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            更多筛选
          </Button>
          {report && applied && (
            <div
              className={styles.resultFilters}
              role="group"
              aria-label="当前结果筛选"
              aria-busy={busy}
            >
              <span>
                {applied.range === "24h"
                  ? `${utc(report.startUnixSeconds).slice(0, 16)} 至 ${utc(report.endUnixSeconds).slice(0, 16)} 前（UTC）`
                  : `${applied.start}${applied.start === applied.end ? "" : ` 至 ${applied.end}`}（${report.timezone ?? dateTimezone}）`}
              </span>
              {" · "}
              {applied.key ? (
                <PrivateName>{labels.get(applied.key)}</PrivateName>
              ) : (
                allKeysLabel
              )}
              {applied.model ? ` · 模型 ${applied.model}` : ""}
              {applied.reasoningEffort
                ? ` · 推理 ${applied.reasoningEffort}`
                : ""}
              {applied.account && (
                <>
                  {" "}
                  ·{" "}
                  <PrivateName>
                    {accountName(applied.account, accounts.data)}
                  </PrivateName>
                </>
              )}
              {applied.client &&
                " · " + (clients[applied.client] ?? "未知客户端")}
              {applied.clientVersion && " · " + applied.clientVersion}
              {applied.transport &&
                " · " + (transports[applied.transport] ?? "未知传输")}
              {applied.fault && " · " + (faults[applied.fault] ?? "未知故障")}
              {applied.mode ? ` · ${modes[applied.mode]}` : ""}
              {applied.failure
                ? ` · ${failures[applied.failure] ?? "其他异常"}`
                : ""}
              {applied.state ? ` · ${states[applied.state]}` : ""}
              {applied.outcome === "failed" ? " · 请求结果：失败" : ""}
              {applied.rejectedOnly ? " · 仅准入前拒绝" : ""}
              {applied.failedOnly ? " · 仅异常结果" : ""}
              {stale ? " · 上次成功快照" : ""}
            </div>
          )}
          <Popover
            position="bottom-end"
            width="min(22rem, calc(100vw - 24px))"
            trapFocus
            returnFocus
          >
            <Popover.Target>
              <Button
                type="button"
                variant="subtle"
                size="compact-sm"
                className={styles.methodButton}
                leftSection={<IconInfoCircle size={15} aria-hidden="true" />}
              >
                统计口径
              </Button>
            </Popover.Target>
            <Popover.Dropdown>
              <Stack gap={4}>
                <Text size="sm" fw={600}>
                  时间与用量
                </Text>
                <Text size="xs">
                  按准入业务日统计，含起止日。最近 24 小时按完整 UTC
                  小时统计。轮换保留原 Key
                  历史，迟到用量补记到原时段。每次查询读取新快照。
                </Text>
                <Text size="sm" fw={600} mt={6}>
                  拒绝诊断
                </Text>
                <Text size="xs">
                  最多查询近 30
                  天的一万条记录。系统繁忙或存储失败时可能缺失，仅用于诊断。
                </Text>
                <Text size="xs" c="dimmed" mt={6}>
                  明细每页最多 10 条，不含请求或响应正文。
                </Text>
              </Stack>
            </Popover.Dropdown>
          </Popover>
        </div>
        <Collapse expanded={advancedOpen} id={advancedID}>
          <div className={styles.advancedFilters}>
            {(["client", "transport", "fault"] as const).map((name) => (
              <Select
                key={name}
                label={
                  {
                    client: "客户端类型",
                    transport: "传输方式",
                    fault: "故障原因",
                  }[name]
                }
                placeholder="全部"
                clearable
                value={draft[name] || null}
                disabled={busy}
                onChange={(value) => update(name, value ?? undefined)}
                data={Object.entries(
                  { client: clients, transport: transports, fault: faults }[
                    name
                  ],
                ).map(([value, label]) => ({ value, label }))}
              />
            ))}
            <TextInput
              label="客户端版本"
              placeholder="全部版本"
              value={draft.clientVersion ?? ""}
              disabled={busy}
              onChange={(e) =>
                update("clientVersion", e.currentTarget.value || undefined)
              }
            />
            <Select
              label="订阅账号"
              placeholder="全部账号"
              searchable
              clearable
              value={draft.account || null}
              disabled={busy}
              onChange={(value) => update("account", value ?? undefined)}
              data={[
                ...new Set(
                  [
                    ...(accounts.data ?? []).map((a) => a.id),
                    draft.account,
                  ].filter((id): id is string => !!id),
                ),
              ].map((value, i) => ({
                value,
                label: masked
                  ? "账号 " + (i + 1)
                  : accountName(value, accounts.data),
              }))}
            />
            <Select
              label="执行模式"
              value={draft.mode}
              disabled={busy}
              onChange={(value) => update("mode", value ?? "")}
              allowDeselect={false}
              data={[
                { value: "", label: "全部模式" },
                ...Object.entries(modes).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
            <Select
              label="错误分类"
              value={draft.failure}
              disabled={busy}
              onChange={(value) => update("failure", value ?? "")}
              allowDeselect={false}
              data={[
                { value: "", label: "全部分类" },
                ...options.failures.map((value) => ({
                  value,
                  label: failures[value] ?? "其他异常",
                })),
              ]}
            />
            <Select
              label="请求结果"
              value={draft.outcome ?? ""}
              disabled={busy}
              onChange={(value) => update("outcome", value ?? "")}
              allowDeselect={false}
              data={[
                { value: "", label: "全部结果" },
                { value: "failed", label: "失败" },
              ]}
            />
            <Select
              label="用量状态"
              value={draft.state}
              disabled={busy}
              onChange={(value) => update("state", value ?? "")}
              allowDeselect={false}
              data={[
                { value: "", label: "全部状态" },
                ...Object.entries(states).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
          </div>
        </Collapse>
      </form>
      {error && !failedPage.current && (
        <ErrorState retry={() => void load({ ...draft })}>
          {error}
          {readAt !== null
            ? ` 保留上次成功快照（${localTime(readAt / 1000)}）。`
            : ""}
        </ErrorState>
      )}
      {navigationNotice && (
        <Text role="status" size="sm">
          {navigationNotice}
        </Text>
      )}
      {error && failedPage.current && !report && (
        <ErrorState
          retryLabel="重试翻页"
          retry={() => {
            const failed = failedPage.current;
            if (failed)
              void load(
                failed.filters,
                failed.cursors,
                failed.index,
                failed.restore,
                true,
                failed.position,
              );
          }}
        >
          {error}
        </ErrorState>
      )}
      {busy && !report && <LoadingState>正在读取用量…</LoadingState>}
      {report && (
        <div aria-busy={busy} className={stale ? styles.stale : undefined}>
          {applied?.rejectionGroup && (
            <Button
              variant="subtle"
              size="compact-sm"
              disabled={busy}
              onClick={clearRejectionGroup}
            >
              返回全部拒绝
            </Button>
          )}
          {!!report.rejectionCounts?.length && (
            <section aria-label="拒绝原因汇总">
              <h3>拒绝原因</h3>
              <ul>
                {report.rejectionCounts.map((item) => {
                  const group = `${item.failure}:${item.reason ?? "unrecorded"}`;
                  const label = `${failures[item.failure] ?? "其他异常"} · ${rejectionReason(item.reason)} · ${item.count.toLocaleString("zh-CN")} 条`;
                  return (
                    <li key={group}>
                      {applied?.rejectionGroup ? (
                        label
                      ) : (
                        <UnstyledButton
                          className={styles.rejectionGroup}
                          type="button"
                          disabled={busy}
                          onClick={() => drillIntoRejections(group)}
                        >
                          {label}
                        </UnstyledButton>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {applied?.rejectedOnly && view !== "records" && (
            <Text size="sm" c="dimmed">
              当前仅筛选准入前拒绝，展示已记录的拒绝原因及明细。取消该筛选后可查看已准入请求的分析。
            </Text>
          )}
          {!applied?.rejectedOnly && view === "performance" && scope && (
            <PerformanceComparison
              filters={scope}
              accounts={accounts.data}
              onUnauthorized={onUnauthorized}
            />
          )}
          {!applied?.rejectedOnly && view === "faults" && scope && (
            <Breakdown
              errors
              filters={scope}
              accounts={accounts.data}
              labels={labels}
              onUnauthorized={onUnauthorized}
              onDrill={drill}
            />
          )}
          {!applied?.rejectedOnly && view === "usage" && (
            <>
              <UsageSummary report={report} />
              <div className={styles.analysisCharts}>
                <UsageTrend report={report} />
                {keyTokens && (
                  <KeyUsageShare
                    usage={keyTokens.map(
                      ({ keyID, incomplete, inputTokens, outputTokens }) => ({
                        keyID,
                        name: labels.get(keyID),
                        incomplete,
                        tokens:
                          inputTokens == null && outputTokens == null
                            ? null
                            : BigInt(inputTokens ?? 0) +
                              BigInt(outputTokens ?? 0),
                      }),
                    )}
                  />
                )}
              </div>
              {scope && (
                <Breakdown
                  filters={scope}
                  accounts={accounts.data}
                  labels={labels}
                  onUnauthorized={onUnauthorized}
                  onDrill={drill}
                />
              )}
            </>
          )}
          {records && (
            <>
              <UsageDisclosure
                className={styles.moreFilters}
                title="更多统计与用量证据"
              >
                <UsageEvidence report={report} expanded />
                <KeyLimitsSummary
                  key={applied?.key ?? ""}
                  keyID={applied?.key ?? ""}
                  refresh={policyRead}
                />
                <Text
                  className={styles.governance}
                  size="sm"
                  my="md"
                  title="缺少完整用量的请求仍保留占用；更改时间范围不会释放。占用不能代表实际费用上界。"
                >
                  {report.lifetimeGovernance.keyID ? "当前 Key" : "全部 Key"}{" "}
                  {terms.exposure}（不受其他筛选影响）：
                  {report.lifetimeGovernance.inFlight} 在途、
                  {report.lifetimeGovernance.unknown} {terms.pending}，
                  {money(report.lifetimeGovernance.exposureMicros)} ⓘ
                  <br />
                  区间{terms.exposure}：
                  {money(report.totals.unresolvedExposureMicros)}
                </Text>
                {report.totals.historicalWithoutTime > 0 && (
                  <p className={styles.warning}>
                    另有 {report.totals.historicalWithoutTime}{" "}
                    条符合其他筛选的历史执行缺少精确准入时间，未纳入本区间；它们仍可能占用待核对占用（预估）。
                  </p>
                )}
              </UsageDisclosure>
              <h3
                ref={requestsHeading}
                tabIndex={-1}
                className={styles.requestsHeading}
              >
                请求明细
              </h3>
              {view === "records" && scope && (
                <CsvExport filters={scope} onUnauthorized={onUnauthorized} />
              )}
              <UsageRequests
                rows={report.rows}
                defaultReasoningEfforts={options.defaultReasoningEfforts}
                onDetail={setDetail}
                retry={() => {
                  if (applied) void load(applied, history, page);
                }}
              />
              {error && failedPage.current && (
                <ErrorState
                  retryLabel="重试翻页"
                  retry={() => {
                    const failed = failedPage.current;
                    if (failed)
                      void load(
                        failed.filters,
                        failed.cursors,
                        failed.index,
                        failed.restore,
                        true,
                        failed.position,
                      );
                  }}
                >
                  第 {failedPage.current.index + 1} 页读取失败。{error}
                  {readAt !== null
                    ? ` 保留上次成功快照（${localTime(readAt / 1000)}）。`
                    : ""}
                </ErrorState>
              )}
              <div className={styles.pagination} aria-label="请求分页">
                <span>第 {page + 1} 页</span>
                <Button
                  variant="default"
                  disabled={
                    busy ||
                    (stale && !failedPage.current) ||
                    !applied ||
                    page === 0
                  }
                  onClick={() => {
                    if (applied)
                      void load(applied, history, page - 1, false, true);
                  }}
                >
                  上一页
                </Button>
                <Button
                  variant="default"
                  disabled={
                    busy ||
                    (stale && !failedPage.current) ||
                    !applied ||
                    !report.nextCursor ||
                    history.length >= 2201
                  }
                  onClick={() => {
                    if (applied && report.nextCursor)
                      void load(
                        applied,
                        [...history.slice(0, page + 1), report.nextCursor],
                        page + 1,
                        false,
                        true,
                      );
                  }}
                >
                  下一页
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      <UsageDetail
        accounts={accounts.data}
        detail={detail}
        onClose={() => setDetail(null)}
      />
    </Paper>
  );
}
