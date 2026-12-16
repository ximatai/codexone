import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";

test("Key owner saves the CLI estimate separately and receives an eligible URL", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await reviewFixture(page);
  const key = state.keys[0];
  await page.route("**/api/keys/options", (route) =>
    route.fulfill({
      json: {
        models: ["synthetic-text"],
        imageModels: [],
        supportsWebsockets: false,
      },
    }),
  );
  let update: unknown;
  await page.route("**/api/keys/*/cli-usage", async (route) => {
    update = route.request().postDataJSON();
    Object.assign(key, {
      revision: key.revision + 1,
      cliUsage: { monthlyBudgetCents: 12500 },
    });
    await route.fulfill({ json: { key } });
  });
  await page.goto("/#/keys?detail=" + encodeURIComponent(key.id));
  const drawer = page.getByRole("dialog", { name: "密钥详情" });
  const displayName = drawer.getByLabel("显示名", { exact: true });
  const saveKey = drawer.getByRole("button", { name: "保存修改" });
  await expect(drawer.getByText("当前生效 · CLI 费用查询已关闭")).toBeVisible();
  await displayName.fill("待保存的名称");
  await drawer.getByRole("switch", { name: "允许 CLI 查看月度费用" }).check();
  await drawer.getByLabel("月度参考预算（美元）").fill("0.001");
  await expect(
    drawer.getByRole("button", { name: "保存 CLI 设置" }),
  ).toBeDisabled();
  await expect(saveKey).toBeDisabled();
  await drawer.getByRole("button", { name: "撤销 CLI 修改" }).click();
  await expect(saveKey).toBeEnabled();
  await expect(drawer.getByLabel("月度参考预算（美元）")).toHaveCount(0);
  expect(update).toBeUndefined();
  await drawer.getByRole("switch", { name: "允许 CLI 查看月度费用" }).check();
  await drawer.getByLabel("月度参考预算（美元）").fill("125");
  await expect(saveKey).toBeDisabled();
  await expect(drawer.getByText("请先保存或撤销 CLI 设置")).toBeVisible();
  await expect(drawer.getByText("尚未保存", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "请先保存或撤销 CLI 设置" }).click();
  await expect(
    drawer.getByRole("switch", { name: "允许 CLI 查看月度费用" }),
  ).toBeFocused();
  await expectNoHorizontalOverflow(page);
  await drawer.getByText("保存 CLI 设置", { exact: true }).click();
  await expect(drawer.getByText("保存 CLI 设置", { exact: true })).toHaveCount(
    0,
  );
  expect(update).toEqual({
    enabled: true,
    monthlyBudgetCents: 12500,
    revision: key.revision - 1,
  });
  await expect(
    drawer.getByText("当前生效 · 月度参考预算 $125.00"),
  ).toBeVisible();
  await expect(displayName).toHaveValue("待保存的名称");
  await expect(saveKey).toBeEnabled();
  await drawer.getByText("客户端配置向导", { exact: true }).click();
  const origin = drawer.getByLabel("数据服务地址");
  await origin.fill("https://gateway.example.invalid");
  await expect(
    drawer.getByText(
      /usage_url = "https:\/\/gateway.example.invalid\/v1\/usage\/me"/,
    ),
  ).toBeVisible();
  await expect(drawer.locator("pre")).toContainText(
    "supports_websockets = false",
  );
  await origin.fill("http://192.168.1.10:18080");
  await expect(drawer.getByText(/已省略 usage_url/)).toBeVisible();
  await expect(drawer.locator("pre")).not.toContainText("usage_url");
  await expectNoHorizontalOverflow(page);
});
