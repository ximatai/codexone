import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../tests/render";
import { PrivacyMask } from "../../shared/privacy-mask";
import { request } from "../../shared/management";
import { Breakdown, cacheShare } from "./Breakdown";
import { CsvExport, collectCsv, csvRow } from "./CsvExport";
import { diagnostic, outputRate } from "./diagnosis";
import { defaults, parseUsage, fetchBreakdown } from "./api";
import { reportFixture } from "./usage.test-data";
vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof import("../../shared/management")>()),
  request: vi.fn(),
}));
afterEach(() => vi.mocked(request).mockReset());
const fixture = reportFixture();
const filters = {
  ...defaults(),
  window: { start: fixture.startUnixSeconds, end: fixture.endUnixSeconds },
  client: "cli",
  transport: "http",
  account: "demo-account",
};
const source = fixture.rows[0];
const row = {
  ...parseUsage(fixture).rows[0],
  accountID: "demo-account",
  id: "demo-attempt",
  keyID: "demo-key",
  displayName: "demo-label",
  principal: '  =demo,"sample"',
  totalMilliseconds: 500,
  firstTokenMilliseconds: 100,
  metrics: { ...source.metrics, outputTokens: "10" },
};
it("exports escaped cells while diagnostic copy excludes all identifiers and user labels", () => {
  const csv = csvRow(row);
  expect(csv).toContain(`"'  =demo,""sample"""`);
  expect(csv).toContain("request-first");
  expect(csv).not.toMatch(/demo-account|demo-key|demo-label|demo-attempt/);
  expect(diagnostic(row)).not.toMatch(/demo|request-first|synthetic-text/);
  expect(outputRate(row)).toBe(20);
  expect(outputRate(row, true)).toBe(25);
  expect(outputRate({ ...row, completeness: "partial" })).toBeNull();
  expect(outputRate({ ...row, firstTokenMilliseconds: 500 }, true)).toBeNull();
  expect(cacheShare("400", "100")).toBe("25.0%");
  expect(cacheShare("0", "0")).toBe("—");
});
it("pins filters, follows the cursor, caps 100 pages and signals omitted records", async () => {
  let n = 0;
  vi.mocked(request).mockImplementation(async () => ({
    rows: Array(100).fill(source),
    nextCursor: "page-" + ++n,
  }));
  const completed = await collectCsv(
    filters,
    new AbortController().signal,
    vi.fn(),
  );
  expect(completed).toMatchObject({ count: 10000, truncated: true });
  expect(request).toHaveBeenCalledTimes(100);
  const last = new URL(
    vi.mocked(request).mock.calls[99][0],
    "https://example.test",
  ).searchParams;
  for (const [k, v] of Object.entries({
    pageOnly: "true",
    client: "cli",
    transport: "http",
    account: "demo-account",
    start: String(filters.window.start),
    after: "page-99",
    limit: "100",
  }))
    expect(last.get(k)).toBe(v);
});
it("stops on cancellation, including when privacy mode changes mid-export", async () => {
  const controller = new AbortController();
  vi.mocked(request).mockResolvedValueOnce({
    rows: Array(100).fill(source),
    nextCursor: "next",
  });
  await expect(
    collectCsv(filters, controller.signal, () => controller.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledTimes(1);
  vi.mocked(request).mockImplementationOnce(() => new Promise(() => {}));
  const widget = (on: boolean) => (
    <PrivacyMask.Provider value={on}>
      <CsvExport filters={filters} onUnauthorized={vi.fn()} />
    </PrivacyMask.Provider>
  );
  const view = render(widget(false));
  fireEvent.click(screen.getByText("导出 CSV"));
  const signal = vi.mocked(request).mock.calls[1][1]?.signal;
  view.rerender(widget(true));
  expect(signal?.aborted).toBe(true);
  expect(screen.getByText("导出 CSV").closest("button")).toBeDisabled();
});
it("drills into named groups, keeps merged groups inert and validates group bounds", async () => {
  const entry = {
    name: "synthetic-text",
    requests: 1,
    failed: 0,
    cancelled: 0,
    succeeded: 1,
    incomplete: 0,
    lastUnixSeconds: fixture.startUnixSeconds,
    groups: 1,
    other: false,
    metrics: source.metrics,
  };
  vi.mocked(request).mockResolvedValueOnce({
    by: "model",
    rows: [entry, { ...entry, name: null, other: true }],
  });
  const drill = vi.fn();
  render(
    <Breakdown
      labels={new Map()}
      filters={filters}
      onUnauthorized={vi.fn()}
      onDrill={drill}
    />,
  );
  fireEvent.click(await screen.findByText("synthetic-text"));
  expect(drill).toHaveBeenCalledWith("model", "synthetic-text", false);
  expect(screen.getByText("其余 1 组").closest("button")).toBeNull();
  vi.mocked(request).mockResolvedValueOnce({
    by: "model",
    rows: [{ ...entry, failed: 1 }],
  });
  await expect(fetchBreakdown(filters, "model")).rejects.toMatchObject({
    code: "invalid_response",
  });
});
it("groups admitted anomalies independently of recorded refusals", async () => {
  vi.mocked(request).mockResolvedValueOnce({ by: "fault", rows: [] });
  render(
    <Breakdown
      errors
      labels={new Map()}
      filters={filters}
      onUnauthorized={vi.fn()}
      onDrill={vi.fn()}
    />,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(vi.mocked(request).mock.calls[0][0]).toContain("failedOnly=true");
  expect(vi.mocked(request).mock.calls[0][0]).toContain("by=fault");
});
