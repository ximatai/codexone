import { test, expect, emptyPerformance, performanceGroup } from "./fixtures";
import { reviewFixture } from "./ui-review-fixture";
import { expectNoHorizontalOverflow } from "./layout";

test("account coverage, confirmed batch, revision conflict and private matrix", async ({
  page,
}, info) => {
  const state = await reviewFixture(page);
  state.accounts.splice(1, 2);
  const [first, second] = state.accounts;
  first.displayName = "合成主账号";
  second.displayName = "合成新账号";
  const directory = {
    revision: 4,
    active: ["demo-astra", "demo-sol", "demo-luna"].map((id) => ({
      id,
      state: "enabled",
      reasoningEfforts: ["high"],
      defaultReasoningEffort: "high",
      routeAccounts: [first.id],
    })),
    observations: {
      [first.id]: {
        revision: first.revision,
        observedAt: Math.floor(Date.now() / 1000),
        models: ["demo-astra", "demo-sol"],
      },
    },
    imageModels: [],
    retired: [],
    candidates: [],
    account: null,
    fetchedAt: null,
    routing: {
      strategy: "inherit",
      effective: "balanced",
      inherited: "balanced",
      priority: [],
    },
  };
  await page.route("**/api/models", (r) => r.fulfill({ json: directory }));
  let reads = 0;
  await page.route("**/api/usage/performance?*", (r) =>
    ++reads === 1
      ? r.fulfill({
          status: 429,
          json: { error: { code: "usage_query_capacity" } },
        })
      : r.fulfill({
          json: {
            truncated: false,
            overall: performanceGroup(null, 90),
            models: {
              count: 2,
              rows: [
                performanceGroup("demo-astra", 30),
                performanceGroup("demo-sol", 60),
              ],
            },
            accounts: { count: 1, rows: [performanceGroup(first.id, 90)] },
          },
        }),
  );
  let writes = 0;
  await page.route("**/api/models/scopes", (r) => {
    expect(r.request().method()).toBe("PUT");
    expect(r.request().postDataJSON()).toEqual({
      revision: directory.revision,
      changes: directory.active
        .slice(0, 2)
        .reverse()
        .map((m) => ({ model: m.id, routeAccounts: [first.id, second.id] })),
    });
    directory.revision++;
    if (++writes === 1)
      return r.fulfill({ status: 409, json: { error: { code: "conflict" } } });
    directory.active
      .slice(0, 2)
      .forEach((m) => m.routeAccounts.push(second.id));
    return r.fulfill({ json: directory });
  });
  await page.goto("/#/accounts");
  const gap = page.getByRole("link", { name: /2 个常用模型未覆盖/ }).first();
  await expect(gap).toBeVisible();
  await expect(page.getByText(/涉及 90 次执行/)).toHaveCount(0);
  expect(reads).toBe(2);
  await gap.click();
  const review = page.getByRole("region", { name: "当前账号路由" });
  await expect(review).toContainText(second.displayName);
  await expect(review.getByText(/涉及 90 次执行/)).toBeVisible();
  const modal = page.getByRole("dialog");
  for (const n of [0, 1]) {
    await review.getByRole("button", { name: "选择要加入的模型" }).click();
    await expect(
      modal.getByRole("checkbox", { name: /demo-luna/ }),
    ).not.toBeChecked();
    await expect(modal.getByRole("checkbox").nth(1)).toHaveAccessibleName(
      /demo-sol/,
    );
    await modal.getByRole("button", { name: "预览变更（2）" }).click();
    expect(writes).toBe(n);
    await modal.getByRole("button", { name: "确认保存（2）" }).click();
    if (!n) {
      await expect(modal.getByText(/本批未保存/)).toBeVisible();
      await expect(
        modal.getByRole("button", { name: "确认保存（2）" }),
      ).toBeDisabled();
      await modal
        .getByRole("button", { name: "关闭", exact: true })
        .last()
        .click();
    }
  }
  await expect(page.getByText(/已更新 2 个模型/)).toBeVisible();
  await expect(review.getByText(/90 \/ 90/)).toHaveCount(0);
  await expect(page.getByText(/模型覆盖率 0% → 100%/)).toBeVisible();
  await expect(page.getByText(/此账号可参与 2 \/ 2/)).toBeVisible();
  await expect(review.getByText(/近七天执行 0 次/)).toBeVisible();
  await page.getByRole("link", { name: "模拟新请求" }).click();
  await expect(page.getByRole("combobox", { name: "模拟模型" })).toHaveValue(
    "demo-sol",
  );
  await expect(
    page.getByRole("button", { name: "选择要加入的模型" }),
  ).toHaveCount(0);
  await expect(page.getByLabel("搜索模型")).toHaveCount(0);
  await expect(review.getByText(/90 \/ 90/)).toBeVisible();
  await page.getByRole("tab", { name: "路由配置" }).click();
  await expect(review).toContainText(second.displayName);
  await page.getByRole("tab", { name: "路由诊断" }).click();
  await expect(review).toContainText(second.displayName);
  await page.getByRole("link", { name: "查看请求记录" }).click();
  await expect
    .poll(() => new URLSearchParams(page.url().split("?")[1]).get("view"))
    .toBe("records");
  await expect
    .poll(() => new URLSearchParams(page.url().split("?")[1]).get("account"))
    .toBe(second.id);
  await page.goto("/#/models?view=routes");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "demo-sol 合成新账号 可参与" }),
  ).toBeVisible();
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("matrix.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "截图隐私模式" }).click();
  await expect(page.getByText("合成新账号")).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoHorizontalOverflow(page);
  await page.locator("summary").filter({ hasText: "demo-sol" }).click();
  await expect(
    page.getByRole("button", { name: "demo-sol 账号 2 可参与" }),
  ).toBeVisible();
  await page.getByRole("checkbox", { name: "选择 demo-sol" }).check();
  await expect(
    page.getByRole("button", { name: "批量配置（1）" }),
  ).toBeEnabled();
  await expectNoHorizontalOverflow(page);
  await page.getByRole("tab", { name: "路由诊断" }).click();
  await expect(page.getByText("模拟新请求", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  expect(writes).toBe(2);
});

test("device onboarding saves the reviewed scope before enable and reports failed discovery", async ({
  page,
}) => {
  const state = await reviewFixture(page);
  const [first, added] = [state.accounts[0], state.accounts[3]];
  state.alerts = 0;
  state.accounts.splice(1);
  added.mode = "disabled";
  const directory = {
    revision: 3,
    active: [
      {
        id: "demo-sol",
        state: "enabled",
        routeAccounts: [first.id],
        defaultReasoningEffort: null,
        reasoningEfforts: [],
      },
    ],
    imageModels: [],
    retired: [],
    candidates: [],
    account: null,
    fetchedAt: null,
  };
  const writes: string[] = [];
  await page.route("**/api/models", (r) => r.fulfill({ json: directory }));
  await page.route("**/api/accounts/authorization", (r) =>
    r.fulfill({
      json: {
        flowID: "demo-flow",
        userCode: "SYNTH-CODE",
        verificationURL: "https://auth.openai.com/codex/device",
        intervalSeconds: 3,
        expiresInSeconds: 900,
      },
    }),
  );
  await page.route("**/api/accounts/authorization/demo-flow", (r) => {
    if (!state.accounts.includes(added)) state.accounts.push(added);
    return r.fulfill({
      json: { status: "completed", accountID: added.id, expiresInSeconds: 890 },
    });
  });
  await page.route("**/api/models/scopes", (r) => {
    expect(r.request().postDataJSON()).toEqual({
      revision: 3,
      changes: [{ model: "demo-sol", routeAccounts: [first.id, added.id] }],
    });
    writes.push("scope");
    directory.revision++;
    directory.active[0].routeAccounts.push(added.id);
    return r.fulfill({ json: directory });
  });
  await page.route("**/api/accounts/" + added.id, (r) => {
    expect(r.request().postDataJSON()).toEqual({
      revision: added.revision,
      mode: "enabled",
    });
    added.mode = "enabled";
    added.revision++;
    writes.push("enable");
    return r.fulfill({ json: { account: added } });
  });
  await page.route("**/api/accounts/" + added.id + "/model-candidates", (r) => {
    writes.push("discover");
    if (writes.length === 4) return r.fulfill({ json: directory });
    return r.fulfill({
      status: 503,
      json: { error: { code: "observation_unavailable" } },
    });
  });
  await page.goto("/#/accounts");
  await page.getByRole("button", { name: "发起账号授权" }).click();
  await page.getByRole("button", { name: "选择要加入的模型" }).click();
  const join = page.getByRole("dialog").filter({ hasText: "请手动选择模型" });
  await expect(
    join.getByRole("button", { name: "预览变更（0）" }),
  ).toBeDisabled();
  await join.getByRole("checkbox", { name: /demo-sol/ }).check();
  await page.getByRole("button", { name: "预览变更（1）" }).click();
  expect(writes).toEqual([]);
  await page.getByRole("button", { name: "确认保存（1）" }).click();
  await page.getByRole("button", { name: "启用账号", exact: true }).click();
  await expect(
    page.getByRole("dialog").getByText(/账号已启用，模型列表刷新失败/),
  ).toBeVisible();
  expect(writes).toEqual(["scope", "enable", "discover"]);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/默认禁用/)).toHaveCount(0);
  await dialog.getByRole("button", { name: "重试刷新" }).click();
  await expect(dialog.getByText("账号已启用。", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/模型列表刷新失败/)).toHaveCount(0);
  expect(writes).toEqual(["scope", "enable", "discover", "discover"]);
  await dialog.getByRole("button", { name: "关闭保存结果" }).click();
  await expect(dialog.getByText(/已更新 1 个模型/)).toHaveCount(0);
});

test("oversized join stays local and primary standby with no samples stays unclassified", async ({
  page,
}) => {
  const state = await reviewFixture(page);
  for (let i = 0; i < state.accounts.length; i++)
    state.accounts[i].id = "demo-" + String(i).padStart(56, "0");
  const target = state.accounts[3];
  const ids = state.accounts.filter((a) => a !== target).map((a) => a.id);
  const directory = {
    revision: 3,
    active: Array.from({ length: 32 }, (_, i) => ({
      id: "demo-model-" + i,
      state: "enabled",
      routeAccounts: ids,
      defaultReasoningEffort: null,
      reasoningEfforts: [],
    })),
    imageModels: [],
    retired: [],
    candidates: [],
    account: null,
    fetchedAt: null,
    routing: {
      strategy: "priority",
      effective: "priority",
      inherited: "balanced",
      priority: [ids[0], target.id],
    },
  };
  await page.route("**/api/models", (r) => r.fulfill({ json: directory }));
  await page.route("**/api/usage/performance?*", (r) =>
    r.fulfill({ json: emptyPerformance() }),
  );
  await page.goto("/#/models?view=routes");
  await page
    .getByRole("button", { name: target.displayName, exact: true })
    .click();
  await expect(page.getByText("近七天暂无请求", { exact: true })).toBeVisible();
  await expect(page.getByText(/近期使用的模型限制/)).toHaveCount(0);
  await page.getByRole("button", { name: "选择要加入的模型" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByText(/请手动选择模型/)).toBeVisible();
  await modal.getByRole("checkbox", { name: "全选模型" }).check();
  await expect(modal.getByText(/超过 8 KiB/)).toBeVisible();
  await expect(modal.getByRole("button", { name: /预览变更/ })).toBeDisabled();
  await modal.getByRole("radio", { name: /改为自动调度/ }).check();
  await expect(modal.getByRole("button", { name: /预览变更/ })).toBeEnabled();
  expect(state.writes).toEqual([]);
});

test("quota progress saves without a priority list and explains both windows", async ({
  page,
}, info) => {
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.keys.splice(1);
  state.accounts.splice(1, 2);
  const a = state.accounts[0];
  a.displayName = "工作站 1";
  state.accounts[1].displayName = "开发环境";
  state.accounts[2].displayName = "备用账号";
  Object.assign(state.keys[0], { displayName: "开发设备" });
  let strategy = "balanced",
    revision = 24;
  const directory = () => ({
    revision,
    active: [
      {
        id: "synthetic-text",
        state: "enabled",
        reasoningEfforts: ["medium"],
        defaultReasoningEffort: "medium",
      },
    ],
    retired: [],
    imageModels: [],
    candidates: [],
    account: null,
    fetchedAt: null,
    routing: {
      strategy,
      effective: strategy,
      inherited: "balanced",
      priority: [],
    },
  });
  await page.route("**/api/models", (r) => r.fulfill({ json: directory() }));
  await page.route("**/api/models/routing", (r) => {
    expect(r.request().postDataJSON()).toEqual({
      revision: 24,
      strategy: "quota_progress",
      priority: [],
    });
    strategy = "quota_progress";
    revision++;
    return r.fulfill({ json: directory() });
  });
  await page.route("**/api/models/preview", (r) => {
    expect(r.request().postDataJSON().revision).toBe(25);
    return r.fulfill({
      json: {
        selected: a.id,
        reason: "reset_due",
        autoResetInSeconds: 5160,
        quotaProgress: [
          { durationSeconds: 18000, deviation: 23.5 },
          { durationSeconds: 604800, deviation: 12.8 },
        ],
        candidates: state.accounts.map((account, i) => ({
          id: account.id,
          active: 0,
          reason: i ? "ready" : "selected",
          until: null,
        })),
      },
    });
  });
  await page.goto("/#/models?view=routes");
  await page.getByRole("button", { name: "切换到暗色模式" }).click();
  await page.getByRole("button", { name: /调整策略/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("账号选择方式").click();
  await page.getByRole("option", { name: "额度进度均衡" }).click();
  await expect(dialog.getByText(/任一周期消耗过快/)).toBeVisible();
  await dialog.screenshot({
    path: info.outputPath("quota-policy.png"),
    animations: "disabled",
  });
  await dialog.getByRole("button", { name: "保存策略" }).click();
  await expect(
    page.getByRole("button", { name: /额度进度均衡.*调整策略/ }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: /额度进度均衡.*调整策略/ }),
  ).toBeVisible();
  await page.goto("/#/accounts");
  await page.getByRole("button", { name: "路由模拟" }).click();
  await dialog.getByLabel("模拟 Key").click();
  await page.getByRole("option", { name: "开发设备" }).click();
  await dialog.getByRole("button", { name: "开始模拟" }).click();
  await expect(
    dialog.getByText(
      /5 小时额度超前 23.5 个百分点 · 每周额度超前 12.8 个百分点/,
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText(/约 1 小时 26 分钟后尝试自动使用重置卡/),
  ).toBeVisible();
  await dialog.screenshot({
    path: info.outputPath("quota-preview.png"),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
});
