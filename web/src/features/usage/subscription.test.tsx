import { report, totals } from "../../../tests/subscription-fixture";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../tests/render";
import { request } from "../../shared/management";
import { PrivacyMask } from "../../shared/privacy-mask";
import { defaults } from "./api";
import {
  cycleFraction,
  comparisonDefaults,
  monthlyCycle,
} from "./subscription";
import { coverageRate } from "./CostVisuals";
import { SubscriptionComparison } from "./SubscriptionComparison";

vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof import("../../shared/management")>()),
  request: vi.fn(),
}));
afterEach(() => {
  vi.mocked(request).mockReset();
  localStorage.clear();
  vi.restoreAllMocks();
});

const filters = {
  ...defaults(),
  window: { start: 86400, end: 172800 },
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
  expect(Object.values(localStorage).map((value) => JSON.parse(value))).toEqual(
    [{ fee: "60", cycleDays: "20", cycleMode: "fixed", renewalDay: "1" }],
  );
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
  expect(screen.queryByText(/同期套餐成本占 API/)).not.toBeInTheDocument();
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

it("compares usable selected text with the full plan while naming legacy gaps", async () => {
  vi.mocked(request).mockResolvedValue({
    ...report,
    totals: {
      ...totals,
      missingWrites: 5,
      media: 1,
      admitted: totals.admitted + 1,
    },
  });
  render(
    <SubscriptionComparison
      filters={{ ...filters, key: "synthetic-key" }}
      onUnauthorized={vi.fn()}
    />,
  );
  await openAnalysis();
  expect(
    await screen.findByText(
      /已计入文本样本参考.*同期套餐成本占 API 25.64%.*1\/3.9/,
    ),
  ).toHaveTextContent("API 费用高出 $9.67");
  expect(
    screen.getByText(/缺失写入证据的输入暂按普通输入计价/),
  ).toHaveTextContent("图片或 SVG 1");
  expect(screen.getByText(/选中范围的用量与全部账号/)).toBeInTheDocument();
});

it.each([
  { historicalWithoutTime: true },
  { totals: { ...totals, apiPicos: "0" } },
  { totals: { ...totals, priced: 0 } },
])(
  "does not derive a ratio without an eligible window or positive amount",
  async (invalid) => {
    vi.mocked(request).mockResolvedValue({ ...report, ...invalid });
    render(
      <SubscriptionComparison filters={filters} onUnauthorized={vi.fn()} />,
    );
    await openAnalysis();
    expect(
      await screen.findByText("默认费率 API 等值费用"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/同期套餐成本占 API/)).not.toBeInTheDocument();
  },
);

it("reprices locally, shows separate default and custom figures, and resets the model", async () => {
  vi.mocked(request).mockResolvedValue(report);
  render(<SubscriptionComparison filters={filters} onUnauthorized={vi.fn()} />);
  await openAnalysis();
  expect(await screen.findByText(/完整窗口用量试算/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("自定义模型单价"));
  const ordinary = await screen.findByLabelText("普通输入单价");
  expect(ordinary).toHaveValue("2");
  fireEvent.change(ordinary, { target: { value: "3" } });
  expect(screen.getByText(/自定义费率 API 等值费用/)).toHaveTextContent(
    "$18.50 · 长上下文额外费用 $3.00",
  );
  expect(
    screen.getByText("默认费率 API 等值费用").nextSibling,
  ).toHaveTextContent("$13.00");
  expect(localStorage.length).toBe(0);
  fireEvent.click(screen.getByText("恢复此模型默认单价"));
  expect(ordinary).toHaveValue("2");
  expect(screen.queryByText(/自定义费率 API 等值费用/)).not.toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
});

it("queries the actual current calendar cycle at business midnight", async () => {
  const utc = (date: string) => Date.parse(date) / 1000;
  const cycleStart = utc("2028-02-28T16:00:00Z");
  const cycleEnd = utc("2028-03-30T16:00:00Z");
  const now = utc("2028-03-01T01:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  localStorage.setItem(
    "codexone.usage.subscription.v1",
    JSON.stringify({
      ...comparisonDefaults,
      cycleMode: "monthly",
      renewalDay: "31",
    }),
  );
  vi.mocked(request).mockResolvedValue({
    ...report,
    startUnixSeconds: cycleStart,
    endUnixSeconds: now,
  });
  render(
    <SubscriptionComparison
      filters={{ ...filters, offsetMinutes: 480 }}
      onUnauthorized={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("套餐价值与 API 费用"));
  expect(
    await screen.findByText(/当前续费周期 2028-02-29 至 2028-03-31/),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByText("使用当前续费周期"));
  fireEvent.click(screen.getByText("分析用量"));
  expect(await screen.findByText(/完整窗口用量试算/)).toBeInTheDocument();
  expect(request).toHaveBeenCalledExactlyOnceWith(
    `/api/usage/cost?start=${cycleStart}&end=${cycleEnd}`,
    { signal: expect.any(AbortSignal) },
  );
  // A sleeping tab may deliver the manual click before the midnight timer.
  vi.mocked(Date.now).mockReturnValue((cycleEnd + 60) * 1000);
  vi.mocked(request).mockResolvedValue({
    ...report,
    startUnixSeconds: cycleEnd,
    endUnixSeconds: cycleEnd + 60,
  });
  fireEvent.click(screen.getByText("重新分析"));
  expect(await screen.findByText(/完整窗口用量试算/)).toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    `/api/usage/cost?start=${cycleEnd}&end=${utc("2028-04-29T16:00:00Z")}`,
    { signal: expect.any(AbortSignal) },
  );
  expect(monthlyCycle(cycleStart - 1, 31, 480)).toEqual({
    start: utc("2028-01-30T16:00:00Z"),
    end: cycleStart,
  });
  const prefs = {
    ...comparisonDefaults,
    cycleMode: "monthly" as const,
    renewalDay: "31",
  };
  expect(
    cycleFraction(prefs, 480, cycleStart - 86400, cycleStart + 86400),
  ).toBeCloseTo(1 / 29 + 1 / 31);
});

it("keeps near-complete and tiny price coverage distinct from the endpoints", () => {
  expect(coverageRate(9999, 10000)).toBe(">99.9%");
  expect(coverageRate(1, 10000)).toBe("<0.1%");
  expect(coverageRate(10000, 10000)).toBe("100.0%");
  expect(coverageRate(0, 10000)).toBe("0.0%");
});
