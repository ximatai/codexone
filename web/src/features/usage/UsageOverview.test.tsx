import { PrivacyMask } from "../../shared/privacy-mask";
import { render } from "../../../tests/render";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useEffect, useState } from "react";
import { UsageOverview, usageNavigationKey } from "./UsageOverview";
import * as api from "./api";
import { reportFixture } from "./usage.test-data";
import { ManagementError } from "../../shared/management";
vi.mock("./api", async (original) => ({
  ...(await original<typeof api>()),
  fetchUsage: vi.fn(),
  fetchPerformance: vi.fn(),
  fetchBreakdown: vi.fn().mockResolvedValue([]),
  fetchUsageOptions: vi.fn(),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
function setup() {
  vi.mocked(api.fetchUsageOptions).mockResolvedValue({
    keys: ["alpha", "beta"],
    models: ["synthetic-text"],
    failures: ["rate_limited"],
  });
  vi.mocked(api.fetchUsage).mockResolvedValue(api.parseUsage(reportFixture()));
}
it("preserves lower-bound evidence and unresolved lifetime usage in the summary", async () => {
  setup();
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  expect(await screen.findAllByText("≥ 10,000,000,000,000,001")).toHaveLength(
    1,
  );
  fireEvent.click(screen.getByText("更多统计与用量证据"));
  await waitFor(() => expect(screen.getByText(/另有 1 条/)).toBeVisible());
  expect(
    screen.getByText(/待核对占用（预估）（不受其他筛选影响）/),
  ).toHaveTextContent("3 待核对");
});
it("keeps the last successful page and applied filters on failure, then retries from page one", async () => {
  setup();
  render(
    <UsageOverview
      view="records"
      selection={null}
      paused={false}
      onUnauthorized={vi.fn()}
    />,
  );
  await screen.findByText("第 1 页");
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByText("第 2 页");
  expect(api.fetchUsage).toHaveBeenLastCalledWith(
    expect.anything(),
    "synthetic_cursor",
    expect.any(AbortSignal),
  );
  fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
  fireEvent.click(await screen.findByRole("combobox", { name: "执行模式" }));
  fireEvent.click(screen.getByRole("option", { name: "压缩" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Key 主体" }));
  fireEvent.click(screen.getByRole("option", { name: "主体未记录 · beta" }));
  vi.mocked(api.fetchUsage).mockRejectedValueOnce(
    new ManagementError(429, "usage_query_capacity"),
  );
  fireEvent.click(screen.getByText("查询用量"));
  await screen.findByRole("alert");
  const appliedFilters = screen.getByRole("group", { name: "当前结果筛选" });
  expect(appliedFilters).toHaveTextContent("全部 Key · 上次成功快照");
  expect(appliedFilters).not.toHaveTextContent("beta");
  expect(appliedFilters).not.toHaveTextContent("压缩");
  expect(screen.getByText("第 2 页")).toBeVisible();
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  fireEvent.click(screen.getByText("查询用量"));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(appliedFilters).toHaveTextContent("beta");
  expect(screen.getByText("第 1 页")).toBeVisible();
  expect(appliedFilters).toHaveTextContent("压缩");
});
it("aborts stale ownership on Key selection, pause and unmount, and clears private data on unauthorized", async () => {
  setup();
  let finish: ((value: api.UsageReport) => void) | undefined;
  let signal: AbortSignal | undefined;
  vi.mocked(api.fetchUsage).mockImplementationOnce(
    (_filters, _cursor, owned) => {
      signal = owned;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  );
  const onUnauthorized = vi.fn();
  const view = render(
    <UsageOverview
      selection={null}
      paused={false}
      onUnauthorized={onUnauthorized}
    />,
  );
  await waitFor(() => expect(signal).toBeDefined());
  view.rerender(
    <UsageOverview
      selection={{ keyID: "beta", sequence: 1 }}
      paused={false}
      onUnauthorized={onUnauthorized}
    />,
  );
  await screen.findByRole("group", { name: "当前结果筛选" });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    finish?.({
      ...api.parseUsage(reportFixture()),
      rows: [
        {
          ...api.parseUsage(reportFixture()).rows[0],
          keyID: "late-private-key",
        },
      ],
    });
  });
  expect(screen.queryByText("late-private-key")).toBeNull();
  view.rerender(
    <UsageOverview
      selection={null}
      paused={true}
      onUnauthorized={onUnauthorized}
    />,
  );
  expect(screen.queryByText("请求明细")).toBeNull();
  vi.mocked(api.fetchUsage).mockRejectedValueOnce(
    new ManagementError(401, "unauthorized"),
  );
  view.rerender(
    <UsageOverview
      selection={null}
      paused={false}
      onUnauthorized={onUnauthorized}
    />,
  );
  await waitFor(() => expect(onUnauthorized).toHaveBeenCalledOnce());
  expect(screen.queryByText("请求明细")).toBeNull();
  view.unmount();
});

it("automatically queries the selected Key, shows principal and durations, and copies the full request ID", async () => {
  setup();
  vi.mocked(api.fetchUsageOptions).mockResolvedValue({
    keys: ["alpha"],
    keyOptions: [
      { id: "alpha", principal: "synthetic-team", displayName: "用量别名" },
    ],
    models: [],
    failures: [],
  });
  const report = api.parseUsage(reportFixture());
  report.rows[0] = {
    ...report.rows[0],
    principal: "synthetic-team",
    displayName: "用量别名",
    routingReason: "soonest_reset",
    firstEventMilliseconds: 12,
    firstTokenMilliseconds: 18,
    firstTextMilliseconds: 25,
    totalMilliseconds: 34,
  };
  vi.mocked(api.fetchUsage).mockResolvedValue(report);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const view = render(
    <UsageOverview
      selection={{ keyID: "alpha", sequence: 1 }}
      paused={false}
      onUnauthorized={vi.fn()}
    />,
  );
  await waitFor(() =>
    expect(api.fetchUsage).toHaveBeenCalledWith(
      expect.objectContaining({ key: "alpha" }),
      null,
      expect.any(AbortSignal),
    ),
  );
  expect((await screen.findAllByText("用量别名")).length).toBeGreaterThan(0);
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "查看详情" }))[0],
  );
  expect((await screen.findAllByText("首事件耗时")).at(-1)).toBeVisible();
  expect(screen.getByText(/优先选择额度最早重置的账号/)).toBeVisible();
  expect(screen.getByText("18 ms")).toBeVisible();
  expect(screen.getByText("25 ms")).toBeVisible();
  expect(screen.getAllByText("12 ms").at(-1)).toBeVisible();
  expect(screen.getAllByText("34 ms").at(-1)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "复制请求 ID" }));
  await waitFor(() => expect(writeText).toHaveBeenCalled());
  expect(writeText).toHaveBeenCalledWith(report.rows[0].requestID);
  expect(document.querySelector("[data-ui-overlay]")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog", { name: "请求详情" })).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[0]);
  expect(document.querySelector("[data-ui-overlay]")).toBeInTheDocument();
  view.unmount();
  expect(screen.queryByRole("dialog", { name: "请求详情" })).toBeNull();
});

it("shows the recorded model, rejected reasoning effort and validation reason", async () => {
  setup();
  const fixture = reportFixture();
  const rejected = {
    ...fixture.rows[0],
    kind: "rejected",
    model: "gpt-6-synthetic",
    state: null,
    outcome: "failed",
    failure: "invalid_request",
    rejectionReason: "reasoning_effort_not_allowed",
    rejectionStage: "validation",
    reasoningEffort: "disabled",
  };
  vi.mocked(api.fetchUsage).mockResolvedValue(
    api.parseUsage({ ...fixture, rows: [rejected] }),
  );
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  const row = await screen.findByRole("row", { name: /gpt-6-synthetic/ });
  expect(within(row).getByText("Persistent（disabled）")).toBeVisible();
  fireEvent.click(within(row).getByRole("button", { name: "查看详情" }));
  const detail = await screen.findByRole("dialog", { name: "请求详情" });
  expect(within(detail).getByText("Persistent（disabled）")).toBeVisible();
  expect(within(detail).getByText("推理档位未获允许")).toBeVisible();
});

it("keeps the completed-hour window through pagination across an hour and renews it on query", async () => {
  setup();
  const now = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse("2026-10-31T10:59:59Z"));
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  await screen.findByText("第 1 页");
  fireEvent.click(screen.getByRole("button", { name: "最近 24 小时" }));
  await waitFor(() =>
    expect(api.fetchUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ range: "24h" }),
      null,
      expect.any(AbortSignal),
    ),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "下一页" })).toBeEnabled(),
  );
  const first = api.usageParameters(
    vi.mocked(api.fetchUsage).mock.lastCall![0],
  );
  now.mockReturnValue(Date.parse("2026-10-31T11:00:01Z"));
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByText("第 2 页");
  const next = api.usageParameters(
    ...(vi.mocked(api.fetchUsage).mock.lastCall!.slice(0, 2) as [
      api.UsageFilters,
      string | null,
    ]),
  );
  expect(next.get("start")).toBe(first.get("start"));
  expect(next.get("end")).toBe(first.get("end"));
  expect(next.get("after")).toBe("synthetic_cursor");
  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  await screen.findByText("第 1 页");
  expect(
    api.usageParameters(vi.mocked(api.fetchUsage).mock.lastCall![0]).get("end"),
  ).toBe(first.get("end"));
  fireEvent.click(screen.getByRole("button", { name: "查询用量" }));
  await waitFor(() =>
    expect(
      api
        .usageParameters(vi.mocked(api.fetchUsage).mock.lastCall![0])
        .get("end"),
    ).toBe(String(Date.parse("2026-10-31T11:00:00Z") / 1000)),
  );
});

it("shows filtered aggregate latency, request duration columns and complete drawer metrics", async () => {
  setup();
  const report = api.parseUsage(reportFixture());
  report.totals.averageFirstEventMilliseconds = 12.5;
  report.totals.p95FirstEventMilliseconds = 60;
  report.totals.averageTotalMilliseconds = 300;
  report.rows[0].firstEventMilliseconds = 15;
  report.rows[0].totalMilliseconds = 200;
  vi.mocked(api.fetchUsage).mockResolvedValue(report);
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  await screen.findByText("12.5 ms");
  expect(screen.getByText("60 ms")).toBeVisible();
  fireEvent.click(screen.getByText("更多统计与用量证据"));
  await waitFor(() => expect(screen.getByText("300 ms")).toBeVisible());
  expect(
    screen.getByRole("columnheader", { name: "首事件耗时" }),
  ).toBeVisible();
  expect(screen.getByText("15 ms")).toBeInTheDocument();
  expect(screen.getByText("200 ms")).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[0]);
  expect((await screen.findAllByText("缓存 token")).at(-1)).toBeVisible();
  expect(screen.getByText("账号")).toBeVisible();
  expect(screen.getByText(/^用量：/)).toBeVisible();
});

it("queries today from business midnight even when the UTC date differs", async () => {
  setup();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-31T18:25:00Z"));
  vi.mocked(api.fetchUsageOptions).mockResolvedValue({
    keys: [],
    models: [],
    failures: [],
    businessDay: { offsetMinutes: 480 },
  });
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  await screen.findByText("第 1 页");
  fireEvent.click(screen.getByRole("button", { name: "最近 24 小时" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "最近 24 小时" }),
    ).toHaveAttribute("aria-pressed", "true"),
  );
  const today = screen.getByRole("button", { name: "今日" });
  fireEvent.click(today);
  await waitFor(() => expect(today).toHaveAttribute("aria-pressed", "true"));
  expect(vi.mocked(api.fetchUsage).mock.lastCall?.[0].window).toEqual({
    start: Date.parse("2026-10-31T16:00:00Z") / 1000,
    end: Date.parse("2026-11-01T16:00:00Z") / 1000,
  });
});

it("derives preset selection only from successfully applied filters", async () => {
  setup();
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  await screen.findByText("第 1 页");
  fireEvent.click(screen.getByRole("button", { name: "最近 7 天" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "最近 7 天" })).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "自定义" }));
  expect(screen.getByRole("button", { name: "自定义" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  vi.mocked(api.fetchUsage).mockRejectedValueOnce(new Error("synthetic"));
  fireEvent.click(screen.getByRole("button", { name: "最近 30 天" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "最近 7 天" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  fireEvent.change(screen.getByLabelText("起始日（UTC）"), {
    target: { value: "2026-01-01" },
  });
  fireEvent.change(screen.getByLabelText("结束日（UTC）"), {
    target: { value: "2026-01-02" },
  });
  fireEvent.click(screen.getByRole("button", { name: "查询用量" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "自定义" })).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );
});

it("U03 restores only after rows commit, even when a frame precedes the slow render", async () => {
  setup();
  const filters = api.defaults();
  const params = api.usageParameters(filters);
  const memory = new Map<string, unknown>([
    [
      usageNavigationKey(filters, 1),
      {
        page: 1,
        history: [null, "synthetic_cursor"],
        scroll: 900,
        window: {
          start: Number(params.get("start")),
          end: Number(params.get("end")),
        },
      },
    ],
  ]);
  let finish!: (value: api.UsageReport) => void;
  vi.mocked(api.fetchUsage).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  // Simulate a frame firing before React commits the state updates from the read.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    callback(0);
    return 1;
  });
  const committed: boolean[] = [];
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation((_x, y) => {
    if (y === 900)
      committed.push(
        !!screen.queryByText("第 2 页") &&
          screen.queryAllByRole("button", { name: "查看详情" }).length > 0,
      );
  });
  render(
    <UsageOverview
      initialFilters={filters}
      requestedPage={1}
      navigationStore={memory}
      selection={null}
      paused={false}
      onUnauthorized={vi.fn()}
    />,
  );
  await waitFor(() => expect(api.fetchUsage).toHaveBeenCalled());
  fireEvent.scroll(window);
  await act(async () => finish(api.parseUsage(reportFixture())));
  await waitFor(() => expect(scroll).toHaveBeenCalledWith(0, 900));
  expect(committed).toEqual([true]);
  expect(screen.getByText("第 2 页")).toBeVisible();
});

it("U03 falls back explicitly when a restored cursor is rejected", async () => {
  setup();
  const filters = api.defaults();
  const params = api.usageParameters(filters);
  const memory = new Map<string, unknown>([
    [
      usageNavigationKey(filters, 1),
      {
        page: 1,
        history: [null, "expired-cursor"],
        scroll: 900,
        window: {
          start: Number(params.get("start")),
          end: Number(params.get("end")),
        },
      },
    ],
  ]);
  vi.mocked(api.fetchUsage).mockRejectedValueOnce(
    new ManagementError(400, "invalid_cursor"),
  );
  render(
    <UsageOverview
      initialFilters={filters}
      requestedPage={1}
      navigationStore={memory}
      selection={null}
      paused={false}
      onUnauthorized={vi.fn()}
    />,
  );
  expect(
    await screen.findByText(
      "原分页已失效，已返回请求明细第一页，请重新核对记录。",
    ),
  ).toBeVisible();
  await screen.findByText("第 1 页");
  expect(api.fetchUsage).toHaveBeenLastCalledWith(
    expect.anything(),
    null,
    expect.any(AbortSignal),
  );
});

it.each([true, false])(
  "P2-2 restores only the matching page snapshot on POP=%s",
  async (restoreView) => {
    setup();
    const filters = api.defaults();
    const memory = new Map<string, unknown>([
      [
        usageNavigationKey(filters, 0),
        {
          page: 0,
          history: [null],
          scroll: 210,
          window: { start: 100, end: 200 },
        },
      ],
      [
        usageNavigationKey(filters, 1),
        {
          page: 1,
          history: [null, "page-two"],
          scroll: 1900,
          window: { start: 300, end: 400 },
        },
      ],
    ]);
    const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    render(
      <UsageOverview
        initialFilters={filters}
        requestedPage={0}
        navigationStore={memory}
        restoreView={restoreView}
        selection={null}
        paused={false}
        onUnauthorized={vi.fn()}
      />,
    );
    await screen.findByText("第 1 页");
    await waitFor(() =>
      expect(scroll).toHaveBeenCalledWith(0, restoreView ? 210 : 0),
    );
    expect(scroll).not.toHaveBeenCalledWith(0, 1900);
    expect(api.fetchUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        window: restoreView ? { start: 100, end: 200 } : expect.anything(),
      }),
      null,
      expect.any(AbortSignal),
    );
  },
);

it("P2-2 P2-5 preserves POP scroll through a slow failed restore and retry", async () => {
  setup();
  const filters = api.defaults();
  const memory = new Map<string, unknown>([
    [
      usageNavigationKey(filters, 1),
      {
        page: 1,
        history: [null, "synthetic_cursor"],
        scroll: 900,
        window: { start: 100, end: 200 },
      },
    ],
  ]);
  let reject!: (cause: Error) => void;
  vi.mocked(api.fetchUsage).mockReturnValueOnce(
    new Promise((_resolve, failure) => {
      reject = failure;
    }),
  );
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  render(
    <UsageOverview
      initialFilters={filters}
      requestedPage={1}
      navigationStore={memory}
      selection={null}
      paused={false}
      onUnauthorized={vi.fn()}
    />,
  );
  await waitFor(() => expect(api.fetchUsage).toHaveBeenCalled());
  fireEvent.scroll(window);
  await act(async () => reject(new ManagementError(429, "synthetic_busy")));
  await screen.findByRole("alert");
  fireEvent.scroll(window);
  fireEvent.click(screen.getByRole("button", { name: "重试翻页" }));
  await waitFor(() => expect(scroll).toHaveBeenCalledWith(0, 900));
  expect(screen.getByText("第 2 页")).toBeVisible();
});

// Mirrors UsagePage: onApplied writes filters/page back into the props, but the
// test decides when that URL echo arrives relative to the user's next action.
function EchoingOverview({
  echoes,
  view,
}: {
  echoes: (() => void)[];
  view: { filters: api.UsageFilters; page: number };
}) {
  const [shown, setShown] = useState(view);
  useEffect(() => setShown(view), [view]);
  return (
    <UsageOverview
      view="records"
      initialFilters={shown.filters}
      requestedPage={shown.page}
      selection={null}
      paused={false}
      onUnauthorized={vi.fn()}
      onApplied={(filters, navigation) =>
        echoes.push(() =>
          setShown({ filters: { ...filters }, page: navigation?.page ?? 0 }),
        )
      }
    />
  );
}

it("a late URL echo of the applied view keeps the user's next-page read running", async () => {
  setup();
  const echoes: (() => void)[] = [];
  render(
    <EchoingOverview
      echoes={echoes}
      view={{ filters: api.defaults(), page: 0 }}
    />,
  );
  await screen.findByText("第 1 页");
  act(() => echoes.shift()!());
  // The user applies a new filter; its URL echo is still pending.
  fireEvent.click(screen.getByRole("combobox", { name: "Key 主体" }));
  fireEvent.click(screen.getByRole("option", { name: "主体未记录 · beta" }));
  fireEvent.click(screen.getByRole("button", { name: "查询用量" }));
  await waitFor(() => expect(echoes).toHaveLength(1));
  let finish!: (value: api.UsageReport) => void;
  let signal: AbortSignal | undefined;
  vi.mocked(api.fetchUsage).mockImplementationOnce((_f, _c, owned) => {
    signal = owned;
    return new Promise((resolve) => (finish = resolve));
  });
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(signal).toBeDefined());
  // The filter's echo lands after the click.
  act(() => echoes.shift()!());
  expect(signal!.aborted).toBe(false);
  await act(async () => finish(api.parseUsage(reportFixture())));
  expect(await screen.findByText("第 2 页")).toBeVisible();
  expect(screen.getByRole("button", { name: "查询用量" })).toBeEnabled();
});

it("navigating back to the shown view retires an in-flight read and clears busy", async () => {
  setup();
  const echoes: (() => void)[] = [];
  const shown = { filters: api.defaults(), page: 0 };
  const view = render(<EchoingOverview echoes={echoes} view={shown} />);
  await screen.findByText("第 1 页");
  act(() => echoes.shift()!());
  let signal: AbortSignal | undefined;
  vi.mocked(api.fetchUsage).mockImplementationOnce((_f, _c, owned) => {
    signal = owned;
    return new Promise(() => {});
  });
  // A route change to another view starts a read; POP back to S before it ends.
  view.rerender(
    <EchoingOverview
      echoes={echoes}
      view={{ filters: { ...shown.filters, key: "beta" }, page: 0 }}
    />,
  );
  await waitFor(() => expect(signal).toBeDefined());
  expect(screen.getByRole("button", { name: "正在查询…" })).toBeDisabled();
  view.rerender(
    <EchoingOverview
      echoes={echoes}
      view={{ filters: { ...shown.filters }, page: 0 }}
    />,
  );
  await waitFor(() => expect(signal!.aborted).toBe(true));
  expect(screen.getByRole("button", { name: "查询用量" })).toBeEnabled();
  expect(screen.getByText("第 1 页")).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Key 主体" })).toHaveValue(
    "全部 Key",
  );
});

it("distinguishes duplicate Key labels in the menu and the applied filter", async () => {
  setup();
  vi.mocked(api.fetchUsageOptions).mockResolvedValue({
    keys: ["alpha", "beta", "gamma", "test", "internal:quota-priming"],
    keyOptions: [
      { id: "alpha", displayName: "办公", principal: "synthetic-office" },
      { id: "beta", displayName: "办公", principal: "synthetic-office" },
      { id: "gamma", displayName: "办公", principal: "synthetic-remote" },
      { id: "test", displayName: "长期测试 Key", principal: "synthetic-test" },
    ],
    models: [],
    failures: [],
  });
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  const selector = await screen.findByRole("combobox", { name: "Key 主体" });
  await waitFor(() => expect(selector).toBeEnabled());
  fireEvent.click(selector);
  expect(screen.getByRole("option", { name: "长期测试 Key" })).toBeVisible();
  expect(
    screen.getByRole("option", { name: "自动预热（系统）" }),
  ).toBeVisible();
  expect(
    screen.getByRole("option", { name: "办公 · synthetic-remote" }),
  ).toBeVisible();
  expect(
    screen.getByRole("option", { name: "办公 · synthetic-office · alpha" }),
  ).toBeVisible();
  const beta = "办公 · synthetic-office · beta";
  fireEvent.click(screen.getByRole("option", { name: beta }));
  fireEvent.click(screen.getByText("查询用量"));
  await waitFor(() =>
    expect(screen.getByLabelText("当前结果筛选")).toHaveTextContent(beta),
  );
  expect(api.fetchUsage).toHaveBeenLastCalledWith(
    expect.objectContaining({ key: "beta" }),
    null,
    expect.any(AbortSignal),
  );
});

it("loads comparisons on demand for the report window and masks account names", async () => {
  setup();
  const group = {
    name: null,
    requests: 2,
    succeeded: 1,
    tokenSamples: 1,
    tokenMedian: 41,
    tokenP95: 41,
    textSamples: 0,
    textMedian: null,
    totalSamples: 0,
    totalMedian: null,
    rateSamples: 0,
    rateMedian: null,
    generationSamples: 0,
    generationMedian: null,
    cacheSamples: 1,
    cacheHitPercent: 0,
  };
  vi.mocked(api.fetchPerformance).mockResolvedValueOnce({
    truncated: false,
    intervalSeconds: 3600,
    trend: [],
    overall: group,
    models: { count: 1, rows: [{ ...group, name: "comparison-model" }] },
    accounts: { count: 1, rows: [{ ...group, name: "accttest" }] },
    keys: { count: 1, rows: [{ ...group, name: "synthetic-key" }] },
  });
  const view = render(
    <PrivacyMask.Provider value={true}>
      <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />
    </PrivacyMask.Provider>,
  );
  const control = await screen.findByText("性能分析");
  expect(api.fetchPerformance).not.toHaveBeenCalled();
  fireEvent.click(control);
  await screen.findByText("comparison-model");
  const report = reportFixture();
  expect(api.fetchPerformance).toHaveBeenCalledWith(
    expect.objectContaining({
      window: { start: report.startUnixSeconds, end: report.endUnixSeconds },
    }),
    expect.any(AbortSignal),
  );
  fireEvent.click(screen.getByText("按账号"));
  await waitFor(() =>
    expect(screen.queryByText("comparison-model")).toBeNull(),
  );
  const table = within(screen.getByText("首 Token P95").closest("table")!);
  expect(table.getByLabelText("已隐藏")).toBeVisible();
  expect(table.queryByText(/accttest/)).toBeNull();
  fireEvent.click(screen.getByText("按 Key"));
  expect(table.getByRole("columnheader", { name: "Key" })).toBeVisible();
  expect(table.getAllByText("0.0%")).toHaveLength(2);
  expect(table.queryByText("synthetic-key")).toBeNull();
  expect(api.fetchPerformance).toHaveBeenCalledTimes(1);
  view.unmount();
});
it("explains an empty performance selection", async () => {
  setup();
  const empty = { count: 0, rows: [] };
  vi.mocked(api.fetchPerformance).mockResolvedValueOnce({
    truncated: false,
    intervalSeconds: 3600,
    trend: [],
    overall: {
      name: null,
      requests: 0,
      succeeded: 0,
      tokenSamples: 0,
      tokenMedian: null,
      tokenP95: null,
      textSamples: 0,
      textMedian: null,
      totalSamples: 0,
      totalMedian: null,
      rateSamples: 0,
      rateMedian: null,
      generationSamples: 0,
      generationMedian: null,
      cacheSamples: 0,
      cacheHitPercent: null,
    },
    models: empty,
    accounts: empty,
    keys: empty,
  });
  render(
    <UsageOverview selection={null} paused={false} onUnauthorized={vi.fn()} />,
  );
  fireEvent.click(await screen.findByText("性能分析"));
  expect(await screen.findByText(/没有已结束的对话生成请求/)).toBeVisible();
});
