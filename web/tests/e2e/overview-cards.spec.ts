import { expect, test } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";

test("long request names yield to timers, Fast and status at desktop and phone widths", async ({
  page,
}) => {
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.accounts.splice(1);
  const alias = "合成团队 " + "LongAccount".repeat(3);
  state.accounts[0].displayName = alias;
  const name = "合成工作站-" + "Unbroken".repeat(18);
  const account = "合成主账号".repeat(24);
  await page.route("**/api/usage/in-flight", (route) =>
    route.fulfill({
      json: {
        rows: [false, true, null].map((hasFirstEvent, i) => ({
          id: "flight-" + i,
          keyID: "key-" + i,
          displayName: name,
          accountID: state.accounts[0].id,
          accountDisplayName: account,
          model: "synthetic-".repeat(16),
          mode: "generation",
          serviceTier: "priority",
          reasoningEffort: "xhigh",
          elapsedSeconds: 30,
          hasFirstEvent,
        })),
      },
    }),
  );
  await page.route("**/api/usage/headroom", (route) =>
    route.fulfill({
      json: {
        capacities: [],
        accounts: [
          {
            id: state.accounts[0].id,
            current: 3,
            limit: 16,
            blocking: true,
            peak24Hours: 5,
          },
        ],
        unknownReconciliation: {
          count: 0,
          beforeUnixSeconds: 0,
          periodSeconds: 86400,
        },
      },
    }),
  );
  await page.goto("/");
  const grid = page.getByLabel("在途请求卡片");
  await expect(grid.getByText(name)).toHaveCount(3);
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalOverflow(page);
    const link = page.getByRole("link", { name: alias, exact: true });
    const concurrency = page.getByText("并发 3 / 16");
    const [nameBox, loadBox] = await Promise.all([
      link.boundingBox(),
      concurrency.boundingBox(),
    ]);
    expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(loadBox!.x);
    expect(Math.abs(nameBox!.y - loadBox!.y)).toBeLessThan(8);
    expect(
      await grid.evaluate((el) =>
        Array.from(el.children).every((card) => {
          const rect = card.getBoundingClientRect();
          return Array.from(
            card.querySelectorAll("p,a,svg,.mantine-Badge-root"),
          ).every((child) => {
            const box = child.getBoundingClientRect();
            return (
              box.width > 0 && box.left >= rect.left && box.right <= rect.right
            );
          });
        }),
      ),
      String(width),
    ).toBe(true);
  }
  await expect(grid.getByRole("img", { name: "等待较久" })).toHaveCount(1);
  await expect(grid.getByText("响应中")).toBeVisible();
  await expect(grid.getByText("未观测")).toBeVisible();
  await expect(page.getByText("并发 3 / 16")).toBeVisible();
  const header = page.locator("header");
  await header.getByRole("button", { name: "查看网关详情" }).click();
  await expect(page.getByRole("link", { name: "查看性能" })).toHaveAttribute(
    "href",
    "#/usage?view=performance",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "截图隐私模式" }).click();
  await expect(grid.getByText(name)).toHaveCount(0);
  await expect(grid.getByTitle(account)).toHaveCount(0);
});
