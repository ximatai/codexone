import { keyReport } from "../../../tests/usage-reports";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderPrivate } from "../../../tests/render";
import { AdminOverview } from "./AdminOverview";
import * as management from "../../shared/management";
import * as accounts from "../account-management/api";
import * as usage from "./round2-api";
import { parseObservability } from "../account-management/observation-api";
import { observationFixture } from "../account-management/observation.test-data";
vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof management>()),
  fetchSession: vi.fn(),
  request: vi.fn(),
}));
vi.mock("../account-management/api", () => ({ fetchAccounts: vi.fn() }));
vi.mock("./round2-api", async (original) => ({
  ...(await original<typeof usage>()),
  fetchKeySummary: vi.fn(),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});
it("shows authenticated daily totals, preserves missing costs, and opens actual storage details", async () => {
  vi.mocked(management.fetchSession).mockResolvedValue({
    csrf: "synthetic-csrf",
  });
  vi.mocked(management.request).mockImplementation(async (path) =>
    path === "/api/attention"
      ? {
          generatedAtUnixSeconds: 1,
          items: [
            {
              kind: "backup_stale",
              severity: "warning",
              subjectType: "system",
              subjectID: null,
              subjectName: null,
              detail: {},
              sinceUnixSeconds: 1,
            },
          ],
        }
      : {
          pressure: "normal",
          admissionAllowed: true,
          optionalWorkAllowed: true,
          availableBytes: 1048576,
          backup: {
            enabled: true,
            lastSuccessUnixSeconds: 1800000000,
            retainedCount: 7,
          },
        },
  );
  vi.mocked(accounts.fetchAccounts).mockResolvedValue([
    {
      id: "synthetic-account",
      revision: 1,
      credentialVersion: 1,
      mode: "enabled",
      authorization: "ready",
      createdAtUnixSeconds: 1,
    },
  ]);
  vi.mocked(usage.fetchKeySummary).mockResolvedValue(
    keyReport([
      {
        keyID: "alpha",
        principal: "synthetic-team",
        admitted: 2,
        failed: 1,
        pending: 1,
        inFlight: 0,
        succeeded: 1,
        cancelled: 0,
      },
      {
        keyID: "beta",
        principal: "other-team",
        admitted: 1,
        failed: 0,
        pending: 1,
        inFlight: 0,
        succeeded: 0,
        cancelled: 0,
      },
    ]),
  );
  const view = renderPrivate(<AdminOverview />);
  await screen.findByText("剩余 1.0 MiB", { exact: true });
  expect(accounts.fetchAccounts).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(usage.fetchKeySummary).toHaveBeenCalledTimes(1));
  expect(
    vi
      .mocked(management.request)
      .mock.calls.filter(([path]) => path === "/api/runtime/storage"),
  ).toHaveLength(1);
  expect(screen.queryByText("今日请求 / 失败")).toBeNull();
  expect(screen.queryByText("费用：估算 $1.25")).toBeNull();
  expect(screen.queryByText("保护未触发")).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole("link", { name: "查看备份" }));
  expect(await screen.findByText("磁盘可用：1.0 MiB")).toBeVisible();
  expect(screen.getByText("保留备份：7")).toBeVisible();
  expect(screen.getByText(/最近成功备份：/)).toHaveTextContent(
    new Date(1800000000 * 1000).toLocaleString(),
  );
  expect(document.querySelector('[data-ui-overlay="true"]')).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(document.querySelector('[data-ui-overlay="true"]')).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "查看备份" }));
  expect(document.querySelector('[data-ui-overlay="true"]')).not.toBeNull();
  view.unmount();
  expect(document.querySelector('[data-ui-overlay="true"]')).toBeNull();
  expect(management.request).toHaveBeenCalledWith(
    "/api/runtime/storage",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it.each(["fresh", "unavailable"] as const)(
  "ages %s quota using monotonic time while preserving unavailable",
  async (state) => {
    vi.mocked(management.fetchSession).mockResolvedValue({
      csrf: "synthetic-csrf",
    });
    vi.mocked(management.request).mockResolvedValue({
      pressure: "normal",
      admissionAllowed: true,
      optionalWorkAllowed: true,
    });
    vi.mocked(usage.fetchKeySummary).mockResolvedValue(keyReport([]));
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "performance"],
    });
    const summary = parseObservability(observationFixture());
    summary.quota.autoResetInSeconds = 1200;
    summary.quota.state = state;
    summary.quota.freshForSeconds = state === "fresh" ? 290 : 0;
    if (state === "unavailable") summary.quota.limits = [];
    vi.mocked(accounts.fetchAccounts).mockResolvedValue([
      {
        id: "synthetic-account",
        revision: 1,
        credentialVersion: 1,
        mode: "enabled",
        authorization: "ready",
        createdAtUnixSeconds: 1,
        observability: summary,
      },
    ]);
    const view = renderPrivate(<AdminOverview />);
    await screen.findByText(
      state === "fresh" ? "未命名账号 · syntheti" : "额度不可用",
    );
    expect(Boolean(screen.queryByText(/20 分钟后尝试自动使用重置卡/))).toBe(
      state === "fresh",
    );
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => {});
    const reads = vi.mocked(accounts.fetchAccounts).mock.calls.length;
    await act(async () => vi.advanceTimersByTime(300000));
    expect(
      screen.getByText(state === "fresh" ? "额度待更新" : "额度不可用"),
    ).toBeVisible();
    expect(screen.queryByText(/自动使用重置卡/)).toBeNull();
    if (state === "unavailable")
      expect(screen.queryByText("额度待更新")).toBeNull();
    expect(accounts.fetchAccounts).toHaveBeenCalledTimes(reads);
    hidden.mockRestore();
    view.unmount();
  },
);
