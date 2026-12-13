import { test, expect } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";

test("pool policy conflict, ordered retry, read-only simulation and masked matrix", async ({
  page,
}, info) => {
  const state = await reviewFixture(page);
  const a = state.accounts[0],
    b = state.accounts[3];
  a.displayName = "合成主账号";
  b.displayName = "合成备用账号";
  a.observability.quota.limits[0].primary.resetsAtUnixSeconds =
    Math.floor(Date.now() / 1000) + 3600;
  state.alerts = 0;
  state.keys.splice(1);
  Object.assign(state.keys[0], {
    reasoningEfforts: { "synthetic-text": ["high"] },
  });
  let revision = 3;
  let priority = [a.id, b.id];
  const actions: unknown[] = [];
  const document = () => ({
    revision,
    active: [
      {
        id: "synthetic-text",
        state: "enabled",
        reasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      },
    ],
    imageModels: [],
    retired: [],
    candidates: [],
    account: null,
    fetchedAt: null,
    observations: {
      [a.id]: {
        revision: a.revision,
        observedAt: Math.floor(Date.now() / 1000),
        models: ["synthetic-text"],
      },
    },
    routing: {
      strategy: "priority",
      effective: "priority",
      inherited: "balanced",
      priority,
    },
  });
  await page.route("**/api/models", (route) =>
    route.fulfill({ json: document() }),
  );
  await page.route("**/api/models/routing", async (route) => {
    expect(route.request().method()).toBe("PUT");
    const body = route.request().postDataJSON();
    expect(body).toEqual({
      revision,
      strategy: "priority",
      priority: [b.id, a.id],
    });
    actions.push(body);
    revision++;
    if (actions.length === 1)
      return route.fulfill({
        status: 409,
        json: { error: { code: "conflict" } },
      });
    priority = body.priority;
    return route.fulfill({ json: document() });
  });
  await page.route("**/api/models/preview", (route) => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    expect(body).toEqual({
      revision: 5,
      key: state.keys[0].id,
      model: "synthetic-text",
      kind: "text",
      effort: "high",
    });
    actions.push(body);
    return route.fulfill({
      json: {
        selected: b.id,
        reason: "priority",
        candidates: [
          { id: b.id, active: 0, reason: "selected", until: null },
          { id: a.id, active: 1, reason: "ready", until: null },
        ],
      },
    });
  });
  await page.goto("/#/accounts");
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "路由策略" }).click();
  for (const version of [3, 4]) {
    await expect(
      dialog.getByText(new RegExp("目录修订 " + version)),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "上移" }).last().click();
    await dialog.getByRole("button", { name: "保存策略" }).click();
    if (version === 3) {
      await expect(dialog.getByText(/目录已更新/)).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "保存策略" }),
      ).toBeDisabled();
      await dialog.getByRole("button", { name: "重新读取" }).click();
    }
  }
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "路由模拟" }).click();
  await dialog.getByLabel("模拟 Key").click();
  await page.getByRole("option", { name: state.keys[0].principal }).click();
  await expect(dialog.getByLabel("推理档位", { exact: true })).toHaveValue(
    "high",
  );
  await dialog.getByRole("button", { name: "开始模拟" }).click();
  await expect(dialog.getByText(/命中主备顺序/)).toBeVisible();
  await expect(dialog.getByText("可用，本次排序靠后")).toBeVisible();
  expect(actions).toHaveLength(3);
  await page.screenshot({ path: info.outputPath("simulation.png") });
  await dialog.getByLabel("清空模拟档位").click();
  await expect(dialog.getByLabel("推理档位", { exact: true })).toHaveValue("");
  await expect(dialog.getByText(/命中主备顺序/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: "额度恢复时间线" }).click();
  await expect(dialog.getByText(/5 小时额度重置/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "截图隐私模式" }).click();
  await page.getByRole("button", { name: "模型可用性矩阵" }).click();
  await expect(dialog.getByText("已发现", { exact: true })).toBeVisible();
  await expect(dialog.getByText(a.displayName)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  expect(state.writes).toEqual([]);
});
test("client setup uses an environment variable and never contacts the supplied address", async ({
  page,
}) => {
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.keys.splice(1);
  const external: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("example.invalid")) external.push(req.url());
  });
  await page.goto("/#/keys");
  await page.getByRole("button", { name: "查看详情" }).first().click();
  const drawer = page.getByRole("dialog", { name: "密钥详情" });
  await drawer.getByRole("button", { name: "客户端配置向导" }).click();
  const origin = drawer.getByLabel("数据服务地址");
  await origin.fill("https://example.invalid/?private");
  await expect(
    drawer.getByRole("button", { name: "复制配置片段" }),
  ).toHaveCount(0);
  await origin.fill("https://example.invalid");
  await expect(drawer.getByText(/env_key = "CODEXONE_API_KEY"/)).toBeVisible();
  await expect(
    drawer.getByRole("button", { name: "复制配置片段" }),
  ).toBeVisible();
  expect(external).toEqual([]);
  expect(state.writes).toEqual([]);
});
