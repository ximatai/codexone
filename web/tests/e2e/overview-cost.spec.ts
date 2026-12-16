import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";
import { report } from "../subscription-fixture";

for (const width of [390, 1440]) {
  test(
    "cost views read once per range and reprice locally at " + width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 920 });
      await reviewFixture(page);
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
      await page.goto("/");
      await expect(page.getByText("套餐价值", { exact: true })).toBeVisible();
      expect(windows).toEqual([]);
      await page.getByText("分析用量", { exact: true }).click();
      await expect(page.getByText("套餐 / API")).toBeVisible();
      expect(windows).toEqual([7 * 86400]);
      await expectNoHorizontalOverflow(page);
      await page.getByRole("link", { name: "查看详情", exact: true }).click();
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
      expect(windows).toEqual([7 * 86400, 7 * 86400]);
      await page.getByText("近 30 天", { exact: true }).click();
      await expect(page.getByText("费用明细")).toBeVisible();
      expect(windows).toEqual([7 * 86400, 7 * 86400, 30 * 86400]);
      await page.getByTitle("隐藏敏感信息").click();
      await expect(page.getByText("隐私模式下已隐藏费用分析。")).toBeVisible();
      await expect(page.getByText("费用明细")).toHaveCount(0);
    },
  );
}

test("monthly cost scope replaces the day selector and restores the original window", async ({
  page,
}) => {
  await reviewFixture(page);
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
        endUnixSeconds: Date.parse("2028-02-29T12:00:00Z") / 1000,
      },
    });
  });
  await page.goto("/#/costs");
  await expect(page.getByText("费用明细")).toBeVisible();
  await page.getByText("套餐设置", { exact: true }).click();
  await page.getByRole("combobox", { name: "续费方式" }).click();
  await page.getByRole("option", { name: "每月指定日" }).click();
  await page.getByLabel("每月续费日").fill("31");
  await page.getByText("使用当前续费周期", { exact: true }).click();
  await expect(page.getByText("费用明细")).toBeVisible();
  await expect(page.getByText("近 7 天", { exact: true })).toHaveCount(0);
  await page.getByText("套餐设置", { exact: true }).click();
  await page.getByRole("button", { name: /当前续费周期 · 返回/ }).click();
  await expect(page.getByText("费用明细")).toBeVisible();
  const day = Date.parse("2028-02-29T00:00:00Z") / 1000;
  const week = [day - 6 * 86400, day + 86400];
  expect(ranges).toEqual([week, [day, day + 31 * 86400], week]);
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
  await expect(page.getByText(/用量查询正忙/)).toBeVisible();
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
