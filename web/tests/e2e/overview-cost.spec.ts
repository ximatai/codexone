import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";
import { report } from "../subscription-fixture";

for (const width of [390, 1440]) {
  test(
    "overview cost analysis reads one aggregate and reprices locally at " +
      width,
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
      await page.getByText("套餐价值与 API 费用", { exact: true }).click();
      expect(windows).toEqual([]);
      await page.getByText("分析用量", { exact: true }).click();
      await expect(page.getByText(/完整窗口用量试算/)).toBeVisible();
      await page.getByText("自定义模型单价", { exact: true }).click();
      await page.getByLabel("普通输入单价").fill("3");
      await expect(page.getByText(/自定义费率 API 等值费用/)).toContainText(
        "$18.50",
      );
      await expectNoHorizontalOverflow(page);
      expect(windows).toEqual([7 * 86400]);
    },
  );
}
