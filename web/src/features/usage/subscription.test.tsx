import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../tests/render";
import { request } from "../../shared/management";
import { PrivacyMask } from "../../shared/privacy-mask";
import { defaults, parseUsage, type UsageRow } from "./api";
import { reportFixture } from "./usage.test-data";
import {
  addRow,
  collectSample,
  compare,
  cost,
  newSample,
  SampleLimit,
} from "./subscription";
import { SubscriptionComparison } from "./SubscriptionComparison";

vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof import("../../shared/management")>()),
  request: vi.fn(),
}));
afterEach(() => vi.mocked(request).mockReset());
const filters = {
  ...defaults(),
  window: { start: 86400, end: 172800 },
  key: "synthetic",
};
const row: UsageRow = {
  ...parseUsage(reportFixture()).rows[0],
  atUnixSeconds: 90000,
  model: "gpt-6.2-sol",
  serviceTier: "priority",
  actualServiceTier: "default",
  metrics: {
    inputTokens: "272000",
    cachedTokens: "200000",
    outputTokens: "1000",
    estimatedMicros: "999999999",
    images: "0",
  },
};

it("prices the entire request only above the threshold, splitting cache and using the actual tier", () => {
  const s = newSample();
  addRow(s, row);
  const group = s.groups.get(row.model!)!;
  expect(cost(group, ["2", "0.1", "10"])).toBeCloseTo(0.174, 8);
  const long = { ...row, metrics: { ...row.metrics, inputTokens: "272001" } };
  addRow(s, { ...long, actualServiceTier: "priority" });
  addRow(s, { ...long, actualServiceTier: "ultrafast" });
  expect(cost(group, ["2", "0.1", "10"])).toBeCloseTo(
    0.174 + 5 * (0.288004 + 0.04 + 0.015),
    8,
  );
  expect(s).toMatchObject({ long: 2, fast: 1, ultra: 1 });
  expect(cost(group, ["2", "", "10"])).toBeNull();
  expect(compare(70, 30, 7 * 86400)).toEqual({
    saving: 63,
    ratio: 10,
    projected: 300,
    plan: 7,
  });
  expect(compare(0, 30, 86400)).toBeNull();
});
it("keeps unknown cache, partial usage, images and unsupported tiers out of the estimate", () => {
  const s = newSample();
  addRow(s, { ...row, kind: "rejected" });
  addRow(s, { ...row, actualServiceTier: null });
  addRow(s, { ...row, actualServiceTier: "other" });
  addRow(s, { ...row, completeness: "partial" });
  addRow(s, { ...row, transport: "images" });
  for (const cachedTokens of [null, "272001"])
    addRow(s, { ...row, metrics: { ...row.metrics, cachedTokens } });
  expect(s).toMatchObject({ admitted: 6, excluded: 5, assumed: 1, fast: 0 });
});
it("does not extrapolate a truncated scan", async () => {
  let calls = 0;
  vi.mocked(request).mockImplementation(async () => ({
    rows: Array(100).fill({ ...row, kind: "rejected", state: null }),
    nextCursor: "next" + ++calls,
  }));
  await expect(
    collectSample(filters, new AbortController().signal, () => {}),
  ).rejects.toThrow(SampleLimit);
  expect(calls).toBe(200);
});
it("reads only on demand, keeps the applied filter and reprices locally", async () => {
  vi.mocked(request).mockResolvedValue({ rows: [row], nextCursor: null });
  render(
    <SubscriptionComparison
      filters={filters}
      expected={1}
      onUnauthorized={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("套餐与 API 费用试算"));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText("开始试算"));
  expect(await screen.findByText("$5.22")).toBeInTheDocument();
  const path = vi.mocked(request).mock.calls[0][0];
  expect(path).toContain("key=synthetic");
  expect(path).toContain("pageOnly=true");
  fireEvent.change(screen.getByLabelText("gpt-6.2-sol 缓存输入"), {
    target: { value: "1" },
  });
  expect(screen.getByText("$10.62")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("套餐月费（美元）"), {
    target: { value: "60" },
  });
  expect(screen.getByText("$2.00")).toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
});
it("aborts a pending read on entering privacy mode", async () => {
  vi.mocked(request).mockImplementation(() => new Promise(() => {}));
  const view = (masked: boolean) => (
    <PrivacyMask.Provider value={masked}>
      <SubscriptionComparison
        filters={filters}
        expected={1}
        onUnauthorized={vi.fn()}
      />
    </PrivacyMask.Provider>
  );
  const { rerender } = render(view(false));
  fireEvent.click(screen.getByText("套餐与 API 费用试算"));
  fireEvent.click(await screen.findByText("开始试算"));
  const signal = vi.mocked(request).mock.calls[0][1]?.signal;
  rerender(view(true));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText("套餐与 API 费用试算")).toBeNull();
});
