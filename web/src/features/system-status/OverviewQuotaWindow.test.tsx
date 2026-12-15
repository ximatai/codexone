import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { render } from "../../../tests/render";
import { PrivacyMask } from "../../shared/privacy-mask";
import { OverviewQuotaWindow } from "./OverviewQuotaWindow";
import { fetchQuotaTrend } from "./quota-trend";

vi.mock("./quota-trend", async (original) => ({
  ...(await original<typeof import("./quota-trend")>()),
  fetchQuotaTrend: vi.fn(),
}));

it("aborts the on-demand read on collapse or entry into privacy mode", async () => {
  const signals: AbortSignal[] = [];
  vi.mocked(fetchQuotaTrend).mockImplementation((_id, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  const at = Math.floor(Date.now() / 1000);
  const renderWindow = (masked: boolean) => (
    <PrivacyMask.Provider value={masked}>
      <OverviewQuotaWindow
        accountID="synthetic-account"
        kind="primary"
        title="5 小时额度"
        value={{
          usedPercent: 60,
          resetsAtUnixSeconds: at + 3600,
          durationSeconds: 18000,
        }}
        unavailable={false}
        observedAt={at}
      />
    </PrivacyMask.Provider>
  );
  const view = render(renderWindow(false));
  expect(signals).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /查看.*趋势/ }));
  await waitFor(() => expect(signals).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: /收起.*趋势/ }));
  expect(signals[0].aborted).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /查看.*趋势/ }));
  await waitFor(() => expect(signals).toHaveLength(2));
  view.rerender(renderWindow(true));
  expect(screen.queryByRole("button", { name: /趋势/ })).toBeNull();
  expect(signals[1].aborted).toBe(true);
  view.rerender(renderWindow(false));
  expect(screen.getByRole("button", { name: /查看.*趋势/ })).toBeVisible();
  expect(signals).toHaveLength(2);
});

it("shows the measured speed and suppresses projections on an expired cycle", async () => {
  const now = Math.floor(Date.now() / 1000);
  const history = (expired: boolean) => {
    const at = expired ? now - 300 : now;
    return {
      reset: expired ? now - 1 : now + 1800,
      duration: 18000,
      samples: Array.from({ length: 13 }, (_, i): [number, number] => [
        at - 3600 + i * 300,
        90 - i * 2,
      ]),
    };
  };
  vi.mocked(fetchQuotaTrend).mockImplementation(async (_id) => ({
    primary: history(_id === "synthetic-expired"),
  }));
  const renderWindow = (expired: boolean) => (
    <OverviewQuotaWindow
      key={String(expired)}
      accountID={expired ? "synthetic-expired" : "synthetic-current"}
      kind="primary"
      title="5 小时额度"
      value={{
        usedPercent: 34,
        resetsAtUnixSeconds: history(expired).reset,
        durationSeconds: 18000,
      }}
      observedAt={history(expired).samples.at(-1)![0]}
      unavailable={false}
    />
  );
  const view = render(renderWindow(false));
  fireEvent.click(screen.getByRole("button", { name: /查看.*趋势/ }));
  expect(
    await screen.findByText(/消耗速度 24.*重置前预计剩余 54%/),
  ).toBeVisible();
  view.rerender(renderWindow(true));
  fireEvent.click(screen.getByRole("button", { name: /查看.*趋势/ }));
  expect(await screen.findByText("额度待更新，预测已暂停")).toBeVisible();
  expect(screen.queryByText(/消耗速度/)).toBeNull();
});
