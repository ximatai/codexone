import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";

for (const width of [1440, 390]) {
  test(`quota history opens on demand at ${width}px`, async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const now = new Date("2026-11-09T10:00:00Z");
    await page.clock.setFixedTime(now);
    const state = await reviewFixture(page);
    state.alerts = 0;
    state.keys.splice(1);
    state.accounts.splice(1);
    const account = state.accounts[0];
    account.displayName = "合成订阅";
    const observation = account.observability.quota;
    const at = now.getTime() / 1000;
    const reset = at + 3600;
    observation.observedAtUnixSeconds = at;
    observation.attemptedAtUnixSeconds = at;
    Object.assign(observation.limits[0].primary, {
      usedPercent: 88,
      resetsAtUnixSeconds: reset,
      durationSeconds: 18000,
    });
    let reads = 0;
    await page.route("**/api/accounts/*/quota-trend", (route) => {
      reads++;
      if (width === 390 && reads === 1) {
        return route.fulfill({
          status: 429,
          json: { error: { code: "quota_trend_capacity" } },
        });
      }
      return route.fulfill({
        json: {
          primary: {
            reset,
            duration: 18000,
            samples: Array.from({ length: 13 }, (_, i) => [
              at - 3600 + i * 300,
              36 - 2 * i,
            ]),
          },
        },
      });
    });
    await page.goto("/");
    const open = page.getByRole("button", { name: "查看5 小时额度趋势" });
    await expect(open).toBeVisible();
    expect(reads).toBe(0);
    const panelID = await open.getAttribute("aria-controls");
    const panel = page.locator(`[id="${panelID}"]`);
    await expect(page.getByText("已用 88%")).toBeVisible();
    await expect(page.getByText("剩余 12%", { exact: true })).toBeVisible();
    await expect(page.getByText("1 小时后重置", { exact: true })).toBeVisible();
    const deviation = page.getByRole("img", {
      name: "比参考进度超前 8.0 个百分点",
    });
    await expect(deviation).toHaveText("进度偏差 8.0");
    await deviation.focus();
    await expect(page.getByRole("tooltip")).toContainText("参考进度 80.0%");
    await open.focus();
    await open.press("Space");
    const chart = panel.getByRole("img", { name: /剩余额度走势/ });
    await expect(chart).toBeVisible();
    if (width === 390) expect(reads).toBe(2);
    await expectNoHorizontalOverflow(page);

    if (width === 1440) {
      await expect(panel.getByText(/预计约 .*后耗尽/)).toBeVisible();
      await page.getByRole("button", { name: "8 小时" }).click();
      await expect(page.getByText("额度周期短于所选参考时段")).toBeVisible();
      await expect(chart).toBeVisible();
    }
    await page.getByRole("button", { name: "收起5 小时额度趋势" }).click();
    await expect(open).toHaveAttribute("aria-expanded", "false");
    await expect(chart).toBeHidden();
    if (width === 390) return;

    Object.assign(observation, {
      state: "stale",
      ageSeconds: 300,
      freshForSeconds: 0,
    });
    await page.reload();
    await open.click();
    await expect(page.getByText("额度待更新，预测已暂停")).toBeVisible();
    await expect(page.getByRole("img", { name: /剩余额度走势/ })).toBeVisible();
  });
}

test("quota trend spans the full cycle without inventing early history", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const now = new Date("2026-11-10T01:00:00Z");
  await page.clock.setFixedTime(now);
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.keys.splice(1);
  state.accounts.splice(1);
  const observation = state.accounts[0].observability.quota;
  const at = now.getTime() / 1000;
  const reset = at + 19 * 3600;
  const duration = 7 * 86400;
  observation.observedAtUnixSeconds = at;
  observation.attemptedAtUnixSeconds = at;
  Object.assign(observation.limits[0].primary, {
    usedPercent: 88,
    resetsAtUnixSeconds: reset,
    durationSeconds: duration,
  });
  await page.route("**/api/accounts/*/quota-trend", (route) =>
    route.fulfill({
      json: {
        primary: {
          reset,
          duration,
          historySegments: [
            [
              [reset - duration + 86400, 80],
              [reset - duration + 90000, 70],
            ],
            [
              [at - 3600, 36],
              [at, 12],
            ],
          ],
          historySampled: true,
          samples: Array.from({ length: 13 }, (_, i) => [
            at - 3600 + i * 300,
            i <= 6 ? 36 - i : 30 - (i - 6) * 3,
          ]),
        },
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /查看.*额度趋势/ }).click();
  const explanation = "阴影表示较快和较慢消耗情景之间的范围";
  const chart = page.getByRole("img", { name: new RegExp(explanation) });
  await expect(chart).toBeVisible();
  const ticks = await chart.locator('text[y="151"]').allTextContents();
  expect(ticks).toHaveLength(3);
  expect(new Set(ticks).size).toBe(3);
  expect(ticks.every((label) => label.includes("/"))).toBe(true);
  const firstPoint = await chart
    .locator("polyline")
    .first()
    .getAttribute("points");
  expect(Number(firstPoint!.split(",")[0])).toBeGreaterThan(30);
  await expect(
    page.getByText("历史曲线已抽样展示，预测使用原始近期数据"),
  ).toBeVisible();
  expect(await chart.locator("polyline").count()).toBe(3);

  await expect(page.getByText(/^(预测|历史)$/)).toHaveText(["预测", "历史"]);
  await page.keyboard.press("Shift+Tab");
  await expect(
    page.getByRole("img", { name: "比参考进度滞后 0.7 个百分点" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: /收起.*额度趋势/ }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByText("预测", { exact: true })).toBeFocused();
  await expect(page.getByRole("tooltip", { name: explanation })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  observation.limits[0].primary.resetsAtUnixSeconds = at + 42 * 3600 + 35 * 60;
  await page.reload();
  await expect(page.getByText("1.77 天后重置", { exact: true })).toBeVisible();

  Object.assign(observation.limits[0].primary, { usedPercent: null });
  await page.reload();
  await expect(
    page.getByText("比例未提供", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("1.77 天后重置", { exact: true })).toBeVisible();
});

test("expired cycle ends at reset and does not draw a future now marker", async ({
  page,
}) => {
  const now = new Date("2026-11-10T01:00:00Z");
  await page.clock.setFixedTime(now);
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.accounts.splice(1);
  const observation = state.accounts[0].observability.quota;
  const at = now.getTime() / 1000;
  const reset = at - 30 * 86400;
  observation.observedAtUnixSeconds = reset - 300;
  observation.attemptedAtUnixSeconds = reset - 300;
  Object.assign(observation.limits[0].primary, {
    usedPercent: 88,
    resetsAtUnixSeconds: reset,
    durationSeconds: 7 * 86400,
  });
  await page.route("**/api/accounts/*/quota-trend", (route) =>
    route.fulfill({
      json: {
        primary: { reset, duration: 7 * 86400, samples: [[reset - 300, 12]] },
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /查看.*额度趋势/ }).click();
  const chart = page.getByRole("img", { name: /剩余额度走势/ });
  await expect(chart).toBeVisible();
  await expect(chart.getByText("重置")).toBeVisible();
  await expect(chart.getByText("现在")).toHaveCount(0);
  await expect(page.getByText("额度待更新，预测已暂停")).toBeVisible();
});
