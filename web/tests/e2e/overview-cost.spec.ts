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
