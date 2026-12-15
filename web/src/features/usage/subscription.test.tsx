import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../tests/render";
import { request } from "../../shared/management";
import { PrivacyMask } from "../../shared/privacy-mask";
import { defaults } from "./api";
import { SubscriptionComparison } from "./SubscriptionComparison";

vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof import("../../shared/management")>()),
  request: vi.fn(),
}));
afterEach(() => {
  vi.mocked(request).mockReset();
  localStorage.clear();
});

const filters = {
  ...defaults(),
  window: { start: 86400, end: 172800 },
};
const totals = {
  admitted: 24000,
  priced: 24000,
  missingUsage: 0,
  media: 0,
  missingPrice: 0,
  unsupportedTier: 0,
  unreportedTier: 0,
  missingWrites: 0,
  longContext: 100,
  standard: 23900,
  fast: 100,
  ultrafast: 0,
  ordinaryPicos: "10000000000000",
  cacheReadPicos: "1000000000000",
  cacheWritePicos: "1000000000000",
  outputPicos: "1000000000000",
  apiPicos: "13000000000000",
  cacheReadSavingsPicos: "3000000000000",
  cacheWritePremiumPicos: "500000000000",
  cachedTokens: "10000",
  write30mTokens: "2000",
  write12hTokens: "1000",
};
const report = {
  startUnixSeconds: 86400,
  endUnixSeconds: 172800,
  priceVersion: "openai-api-usd-2026-12-15",
  archived: false,
  historicalWithoutTime: false,
  totals,
  byModel: [{ name: "gpt-6.2-sol", totals }],
  byKey: [{ name: "synthetic-key", totals }],
};
async function openAnalysis() {
  fireEvent.click(screen.getByText("套餐价值与 API 费用"));
  fireEvent.click(await screen.findByText("分析用量"));
}

it("uses one aggregate request for a large window and stores only resettable plan values", async () => {
  vi.mocked(request).mockResolvedValue(report);
  render(<SubscriptionComparison filters={filters} onUnauthorized={vi.fn()} />);
  expect(request).not.toHaveBeenCalled();
  await openAnalysis();
  expect(await screen.findByText(/24,000 \/ 24,000 条/)).toBeInTheDocument();
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "/api/usage/cost?start=86400&end=172800",
    { signal: expect.any(AbortSignal) },
  );
  fireEvent.change(screen.getByLabelText("套餐月费（美元）"), {
    target: { value: "60" },
  });
  fireEvent.change(screen.getByLabelText("续费周期（天）"), {
    target: { value: "20" },
  });
  expect(screen.getAllByText("$3.00").length).toBeGreaterThan(0);
  expect(Object.values(localStorage)).toEqual([
    '{"fee":"60","cycleDays":"20"}',
  ]);
  fireEvent.click(screen.getByText("重置套餐偏好"));
  expect(screen.getByLabelText("续费周期（天）")).toHaveValue("30");
  expect(localStorage.length).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
});

it("reports missing evidence and withholds the savings comparison", async () => {
  vi.mocked(request).mockResolvedValue({
    ...report,
    totals: { ...totals, missingWrites: 1 },
    archived: true,
  });
  render(<SubscriptionComparison filters={filters} onUnauthorized={vi.fn()} />);
  await openAnalysis();
  expect(
    await screen.findByText(/缓存写入证据缺失 1 · 区间可能包含已归档/),
  ).toBeInTheDocument();
  expect(screen.getByText("同期套餐节省").nextSibling).toHaveTextContent("—");
});

it("aborts the read and hides cost results on entering privacy mode", async () => {
  vi.mocked(request).mockImplementation(() => new Promise(() => {}));
  const view = (masked: boolean) => (
    <PrivacyMask.Provider value={masked}>
      <SubscriptionComparison filters={filters} onUnauthorized={vi.fn()} />
    </PrivacyMask.Provider>
  );
  const { rerender } = render(view(false));
  await openAnalysis();
  const signal = vi.mocked(request).mock.calls[0][1]?.signal;
  rerender(view(true));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText("套餐价值与 API 费用")).toBeNull();
});
