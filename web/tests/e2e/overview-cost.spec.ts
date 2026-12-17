import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";
import { report } from "../subscription-fixture";

for (const width of [390, 1440]) {
  test(
    "cost views read once per range and reprice locally at " + width,
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 920 });
      const state = await reviewFixture(page);
      state.alerts = 1;
      state.keys.splice(4);
      const windows: number[] = [];
      await page.route("**/api/usage/cost?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const start = Number(params.get("start"));
        const end = Number(params.get("end"));
        windows.push(end - start);
        return route.fulfill({
          json: {
            ...report,
            startUnixSeconds: start,
            endUnixSeconds: end - 3600,
          },
        });
      });
      await page.route("**/api/usage/daily?days=7&end=*", (route) => {
        expect(
          new URL(route.request().url()).searchParams.get("forecast"),
        ).toBe("true");
        const end = Number(
          new URL(route.request().url()).searchParams.get("end"),
        );
        return route.fulfill({
          json: {
            timezone: "UTC",
            forecastHistory: true,
            buckets: Array.from({ length: 7 }, (_, i) => ({
              atUnixSeconds: end - (7 - i) * 86400,
              requests: 2,
              metrics: { apiPicos: "1000000000000", apiPriced: 2 },
            })),
          },
        });
      });
      await page.goto("/");
      await expect(page.getByLabel("订阅额度与系统状态")).toBeVisible();
      await expect(page.getByText("套餐价值", { exact: true })).toHaveCount(0);
      await expect(page.getByText("分析用量", { exact: true })).toHaveCount(0);
      expect(windows).toEqual([]);
      await expectNoHorizontalOverflow(page);
      if (width === 390)
        await page.getByRole("button", { name: "打开导航" }).click();
      await page.getByRole("link", { name: "费用分析" }).click();
      await expect(
        page.getByText("已分摊订阅成本", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("预计 30 天 API 费用")).toBeVisible();
      await expect(page.getByText("$30.00", { exact: true })).toBeVisible();
      await expect(page.getByText(/已计价 14\/14/)).toBeVisible();
      if (width === 1440)
        await page.screenshot({
          path: info.outputPath("cost-dashboard.png"),
          animations: "disabled",
        });
      expect(windows).toEqual([30 * 86400]);
      await expect(page.getByText("费用明细")).toBeVisible();
      await page.getByText("按 Key", { exact: true }).click();
      await expect(
        page.getByText("synthetic-key", { exact: true }),
      ).toBeVisible();
      await page.getByText("套餐设置", { exact: true }).click();
      await page.getByLabel("套餐月费（美元）").fill("120");
      await expect(page.getByText("套餐多支出", { exact: true })).toBeVisible();
      await page.getByText("自定义模型单价", { exact: true }).click();
      await page.getByLabel("普通输入单价").fill("3");
      await expect(page.getByText(/自定义费率 API 等值费用/)).toContainText(
        "$18.50",
      );
      await expectNoHorizontalOverflow(page);
      expect(windows).toEqual([30 * 86400]);
      await page.getByText("近 7 天", { exact: true }).click();
      await expect(page.getByText("费用明细")).toBeVisible();
      expect(windows).toEqual([30 * 86400, 7 * 86400]);
      await page.getByLabel("续费周期（天）").fill("14");
      // Editing the plan must not change a manually chosen seven-day window.
      await page.getByText("近 14 天", { exact: true }).click();
      await expect(page.getByText("费用明细")).toBeVisible();
      expect(windows).toEqual([30 * 86400, 7 * 86400, 14 * 86400]);
      await page.getByLabel("续费周期（天）").clear();
      await expect(page.getByText("费用明细")).toHaveCount(0);
      expect(windows).toHaveLength(3);
      await page.reload();
      await expect(page.getByText("费用明细")).toBeVisible();
      expect(windows.at(-1)).toBe(14 * 86400);
      await page.getByTitle("隐藏敏感信息").click();
      await expect(page.getByText("隐私模式下已隐藏费用分析。")).toBeVisible();
      await expect(page.getByText("费用明细")).toHaveCount(0);
    },
  );
}

test("opens the saved monthly cycle, follows short months and switches directly to rolling days", async ({
  page,
}) => {
  await reviewFixture(page);
  await page.setViewportSize({ width: 390, height: 920 });
  await page.clock.setFixedTime(new Date("2028-02-29T12:00:00Z"));
  const ranges: number[][] = [];
  await page.route("**/api/usage/cost?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const start = Number(params.get("start"));
    const end = Number(params.get("end"));
    ranges.push([start, end]);
    return route.fulfill({
      json: {
        ...report,
        startUnixSeconds: start,
        endUnixSeconds: end - 1,
      },
    });
  });
  await page.addInitScript(() =>
    localStorage.setItem(
      "codexone.usage.subscription.v1",
      JSON.stringify({
        fee: "100",
        cycleMode: "monthly",
        cycleDays: "30",
        renewalDay: "31",
      }),
    ),
  );
  await page.goto("/#/costs");
  await expect(page.getByText("费用明细")).toBeVisible();
  await expect(page.getByText("当前续费周期", { exact: true })).toBeVisible();
  await expect(page.getByText("近 7 天", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.clock.setFixedTime(new Date("2028-03-01T00:01:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.setFixedTime(new Date("2028-03-31T00:01:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByText(/2028-03-31 至 2028-04-29/).first(),
  ).toBeVisible();
  await expect(page.getByText("费用明细")).toBeVisible();
  await page.getByText("近 7 天", { exact: true }).click();
  await expect(page.getByText("费用明细")).toBeVisible();
  const day = Date.parse("2028-02-29T00:00:00Z") / 1000;
  const next = day + 31 * 86400;
  expect(ranges).toEqual([
    [day, next],
    [next, next + 30 * 86400],
    [next - 6 * 86400, next + 86400],
  ]);
});

test("retries a busy reader and refreshes the rolling range on manual analysis after midnight", async ({
  page,
}) => {
  await reviewFixture(page);
  await page.clock.setFixedTime(new Date("2028-02-29T23:59:59Z"));
  const ends: number[] = [];
  await page.route("**/api/usage/cost?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const end = Number(params.get("end"));
    ends.push(end);
    if (ends.length === 1)
      return route.fulfill({
        status: 429,
        json: { error: { code: "usage_query_capacity" } },
      });
    return route.fulfill({
      json: {
        ...report,
        startUnixSeconds: Number(params.get("start")),
        endUnixSeconds: end - 1,
      },
    });
  });
  await page.goto("/#/costs");
  await expect(page.getByText("费用明细")).toBeVisible();
  await page.clock.setFixedTime(new Date("2028-03-01T00:01:00Z"));
  await page.getByText("重新分析", { exact: true }).click();
  await expect(page.getByText(/2028-02-01 至 2028-03-01/)).toBeVisible();
  await expect(page.getByText("费用明细")).toBeVisible();
  const end = Date.parse("2028-03-01T00:00:00Z") / 1000;
  expect(ends).toEqual([end, end, end + 86400]);
});

test("compares two observed intervals on demand and clears results on scope and privacy changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await reviewFixture(page);
  const periods: string[] = [];
  await page.route("**/api/usage/cost?*", (route) =>
    route.fulfill({
      status: 429,
      json: { error: { code: "usage_query_capacity" } },
    }),
  );
  await page.route("**/api/usage/efficiency?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account")).toBe(state.accounts[0].id);
    periods.push(params.get("hours")!);
    const now = 1800000000;
    const interval = (start: number, points: number) => ({
      start,
      end: start + 3600,
      dropPoints: points,
      requests: 30,
      apiPicos: "12000000000000",
      estimatedWrites: 0,
      estimatedTier: 0,
    });
    return route.fulfill({
      json:
        params.get("hours") === "1"
          ? {
              state: "ready",
              durationSeconds: 604800,
              resetAt: now + 86400,
              model: "gpt-6.2-sol",
              previous: interval(now - 7200, 3),
              current: interval(now - 3600, 2),
            }
          : { state: "mixed_models" },
    });
  });
  await page.goto("/#/costs");
  await expect(page.getByText(/用量查询正忙/)).toBeVisible({ timeout: 8000 });
  expect(periods).toEqual([]);
  await page.getByText("套餐消耗效率", { exact: true }).click();
  await expect(page.getByText(/每 1% 对应价值.*50.0%/)).toBeVisible();
  await expect(page.getByText("$6.00 / 1%", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.getByText("6 小时", { exact: true }).click();
  await expect(page.getByText(/混用了多个模型/)).toBeVisible();
  await expect(page.getByText(/每 1% 对应价值/)).toHaveCount(0);
  expect(periods).toEqual(["1", "6"]);
  await page.getByTitle("隐藏敏感信息").click();
  await expect(page.getByText("套餐消耗效率")).toHaveCount(0);
});

test("rolls today forward at business midnight and cancels a pending retry on privacy change", async ({
  page,
}) => {
  await reviewFixture(page);
  await page.clock.install({ time: new Date("2028-02-29T23:59:00Z") });
  const ends: number[] = [];
  await page.route("**/api/usage/cost?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const end = Number(params.get("end"));
    ends.push(end);
    if (ends.length > 1)
      return route.fulfill({
        status: 429,
        json: { error: { code: "usage_query_capacity" } },
      });
    return route.fulfill({
      json: {
        ...report,
        startUnixSeconds: Number(params.get("start")),
        endUnixSeconds: end - 1,
      },
    });
  });
  await page.goto("/#/costs");
  await expect(page.getByText("费用明细")).toBeVisible();
  await page.clock.pauseAt(new Date("2028-03-01T00:00:00Z"));
  await expect(page.getByText(/2028-02-01 至 2028-03-01/)).toBeVisible();
  await expect(page.getByText("费用明细")).toHaveCount(0);
  await expect.poll(() => ends.length).toBe(2);
  await page.getByTitle("隐藏敏感信息").click();
  await expect(page.getByText("隐私模式下已隐藏费用分析。")).toBeVisible();
  await page.clock.fastForward(6000);
  expect(ends[1] - ends[0]).toBe(86400);
  expect(ends).toHaveLength(2);
});
