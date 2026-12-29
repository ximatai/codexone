import { expect, test } from "./fixtures";
import { expectNoHorizontalOverflow } from "./layout";
import { reviewFixture } from "./ui-review-fixture";

test("offers manual image setup when discovery omits the capability declaration", async ({
  page,
}) => {
  const fixture = await reviewFixture(page);
  let revision = 4;
  let configured = false;
  let conflict = true;
  const writes: string[] = [];
  const document = () => ({
    revision,
    active: [
      {
        id: "demo-sol",
        state: "enabled",
        reasoningEfforts: ["medium"],
        defaultReasoningEffort: "medium",
      },
    ],
    retired: [],
    candidates: [],
    imageModels: configured ? ["gpt-image-2"] : [],
    imageGeneration: configured
      ? {
          defaultModel: "gpt-image-2",
          models: [
            {
              id: "gpt-image-2",
              inputMicrosPerMillion: 5_000_000,
              outputMicrosPerMillion: 30_000_000,
            },
          ],
        }
      : null,
    imageConcurrency: configured ? 2 : undefined,
    account: "synthetic-account-0",
    candidateModels: ["demo-sol"],
    fetchedAt: 1_785_000_000,
  });
  await page.route("**/api/models", async (route) => {
    await route.fulfill({ json: document() });
  });
  await page.route("**/api/models/images", async (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataJSON()).toEqual({
      revision: 4,
      enabled: true,
      defaultModel: "gpt-image-2",
      models: [
        {
          id: "gpt-image-2",
          inputMicrosPerMillion: 5_000_000,
          outputMicrosPerMillion: 30_000_000,
        },
      ],
      imageConcurrency: 2,
    });
    writes.push("/api/models/images");
    if (conflict) {
      conflict = false;
      return route.fulfill({
        status: 409,
        json: { error: { code: "revision_conflict" } },
      });
    }
    configured = true;
    revision++;
    await route.fulfill({ json: document() });
  });
  await page.route("**/api/keys/options", (route) =>
    route.fulfill({ json: { models: ["demo-sol"], imageModels: [] } }),
  );
  await page.goto("/#/models");
  const alert = page.getByRole("alert", {
    name: "未声明图片能力，但可以手动配置",
  });
  await expect(alert).toContainText("上游未返回能力声明，请确认订阅权限");
  await page.getByRole("button", { name: "手动配置图片能力" }).click();
  const modal = page.getByRole("dialog", { name: "手动配置图片能力" });
  await expect(modal).toContainText("上游未返回能力声明，请确认订阅权限");
  await modal.getByRole("button", { name: "在线启用图片能力" }).click();
  await expect(modal).toContainText("图片配置保存失败");
  await modal.getByRole("button", { name: "在线启用图片能力" }).click();
  await expect(modal).not.toBeVisible();
  await expect(page.getByText("gpt-image-2", { exact: true })).toBeVisible();
  expect(writes).toEqual(["/api/models/images", "/api/models/images"]);
  expect(fixture.writes.some(({ path }) => path.startsWith("/api/keys"))).toBe(
    false,
  );
});

test("reviews enabled model profile changes before applying incompatible settings", async ({
  page,
}) => {
  await reviewFixture(page);
  const current = {
    id: "demo-sol",
    state: "enabled",
    visionInput: false,
    reasoningEfforts: ["high"],
    supportedReasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "high",
    contextWindow: 272_000,
    maxContextWindow: 500_000,
  };
  const replacement = {
    ...current,
    visionInput: true,
    reasoningEfforts: ["medium"],
    supportedReasoningEfforts: ["medium"],
    defaultReasoningEffort: "medium",
    contextWindow: 500_000,
    maxContextWindow: 1_000_000,
    resetReasoningRequired: true,
  };
  let applied = false;
  const candidateRevision = "00000000-0000-4000-8000-000000000000";
  const document = () => ({
    revision: applied ? 5 : 4,
    active: [
      applied ? replacement : { ...current, profileUpdate: replacement },
    ],
    retired: [],
    candidates: [],
    imageModels: [],
    account: "synthetic-account",
    candidateRevision,
    fetchedAt: 1_785_000_000,
  });
  await page.route("**/api/models", (route) =>
    route.fulfill({ json: document() }),
  );
  await page.route("**/api/accounts", (route) =>
    route.fulfill({ json: { accounts: [], nextCursor: null } }),
  );
  await page.route("**/api/models/profile", async (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataJSON()).toEqual({
      model: current.id,
      revision: 4,
      candidateRevision,
      resetReasoningSettings: true,
    });
    applied = true;
    await route.fulfill({ json: document() });
  });
  await page.goto("/#/models");
  await page.getByRole("button", { name: "资料更新", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "更新模型资料" });
  await expect(modal.getByText("最大窗口 500,000 → 1,000,000")).toBeVisible();
  await expect(
    modal.getByText("获视觉输入权限且可使用该模型的 Key 将可以处理图片。"),
  ).toBeVisible();
  const save = modal.getByRole("button", { name: "确认更新", exact: true });
  await expect(save).toBeDisabled();
  await modal.getByRole("checkbox").check();
  await save.click();
  await expect(modal).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "资料更新", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("模型资料已更新。")).toBeVisible();
});

for (const width of [1320, 390]) {
  test(`updates model and Key reasoning settings at ${width}px`, async ({
    page,
  }, info) => {
    await reviewFixture(page);
    await page.setViewportSize({ width, height: 900 });
    const model = (
      id: string,
      state: string,
      reasoningEfforts = ["low", "medium", "high", "xhigh"],
    ) => ({
      id,
      state,
      reasoningEfforts,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: reasoningEfforts,
      profileDefaultReasoningEffort: "medium",
      configuredDefaultReasoningEffort: null as string | null,
    });
    const active = [
      model("demo-sol", "enabled"),
      model("demo-terra", "enabled", ["medium", "high", "xhigh"]),
      model("demo-luna", "enabled", ["low", "medium", "high"]),
    ];
    let refreshed = false;
    let revision = 0;
    const document = () => ({
      revision,
      active,
      imageModels: ["demo-image"],
      retired: [
        {
          ...model("demo-legacy", "retired"),
          visionInput: true,
          previousVisionInput: false,
        },
      ],
      candidates: refreshed
        ? [
            ...(active.some((item) => item.id === "gpt-5.6-luna")
              ? []
              : [model("gpt-5.6-luna", "candidate")]),
            model("demo-edge", "incomplete"),
          ]
        : [],
      account: refreshed ? "synthetic-account-0" : null,
      candidateRevision: refreshed
        ? "00000000-0000-4000-8000-000000000000"
        : null,
      fetchedAt: refreshed ? 1_785_000_000 : null,
    });
    await page.route("**/api/models", async (route) => {
      if (route.request().method() === "PUT") {
        expect(route.request().postDataJSON()).toEqual({
          revision: 1,
          candidateRevision: "00000000-0000-4000-8000-000000000000",
          model: "gpt-5.6-luna",
          enabled: true,
          routeAccounts: [],
          inputMicrosPerMillion: 200_000,
          outputMicrosPerMillion: 1_234_567,
          allowedReasoningEfforts: ["medium", "high"],
          defaultReasoningEffort: "high",
        });
        revision++;
        active.push({
          ...model("gpt-5.6-luna", "enabled"),
          reasoningEfforts: ["medium", "high"],
          configuredDefaultReasoningEffort: "high",
          defaultReasoningEffort: "high",
        });
      }
      await route.fulfill({ json: document() });
    });
    await page.route("**/api/models/reasoning", async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        revision: 0,
        model: "demo-sol",
        allowedReasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
      });
      revision++;
      active[0] = {
        ...active[0],
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
        configuredDefaultReasoningEffort: "high",
      };
      await route.fulfill({ json: document() });
    });
    await page.route("**/api/accounts/*/model-candidates", async (route) => {
      refreshed = true;
      await route.fulfill({ json: document() });
    });
    await page.route("**/api/accounts", (route) =>
      route.fulfill({
        json: {
          accounts: [
            {
              id: "synthetic-account-0",
              displayName: "演示订阅账号",
              revision: 1,
              credentialVersion: 1,
              mode: "enabled",
              authorization: "ready",
              createdAtUnixSeconds: 1,
            },
          ],
          nextCursor: null,
        },
      }),
    );
    await page.route("**/api/keys/options", (route) =>
      route.fulfill({
        json: {
          models: active.map((item) => item.id),
          imageModels: ["demo-image"],
          reasoningEfforts: Object.fromEntries(
            active.map((item) => [item.id, item.reasoningEfforts]),
          ),
        },
      }),
    );
    const key = {
      id: "synthetic-key-0",
      displayName: "日常开发",
      principal: "demo-dev",
      revision: 1,
      enabled: true,
      models: ["demo-sol", "demo-luna"],
      imageModels: [],
      reasoningEfforts: { "demo-sol": ["low", "medium"] } as Record<
        string,
        string[]
      >,
      visionInput: true,
      imageGeneration: false,
      createdAtUnixSeconds: 1_785_000_000,
      limits: { tokens: 10_000_000, active: 4 },
    };
    await page.route("**/api/keys**", (route) => {
      if (new URL(route.request().url()).pathname === "/api/keys/options")
        return route.fallback();
      if (route.request().method() === "PUT") {
        const draft = route.request().postDataJSON();
        expect(draft.reasoningEfforts).toEqual({
          "demo-sol": ["low", "medium"],
          "gpt-5.6-luna": ["high"],
        });
        key.models = draft.models;
        key.reasoningEfforts = draft.reasoningEfforts;
        key.revision++;
        return route.fulfill({ json: { key } });
      }
      return route.fulfill({ json: { keys: [key], nextCursor: null } });
    });
    await page.goto("/#/models");
    await page
      .getByRole("button", { name: "详情", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "推理设置" }).first().click();
    const settings = page.getByRole("dialog", { name: "推理设置" });
    await settings.getByRole("checkbox", { name: "xhigh" }).uncheck();
    await settings.getByRole("combobox", { name: "默认档位" }).click();
    await page.getByRole("option", { name: "high", exact: true }).click();
    await expectNoHorizontalOverflow(page);
    await settings.getByRole("button", { name: "保存" }).click();
    await expect(page.getByText("推理设置已保存。")).toBeVisible();
    await expect(page.getByText("默认 high", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "发现与更新" }).first().click();
    await page.getByRole("button", { name: "刷新候选" }).click();
    await expect(page.getByText("demo-edge", { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    if (width === 1320) {
      await page.screenshot({
        path: info.outputPath("model-directory.png"),
        fullPage: true,
        animations: "disabled",
      });
    }
    await page.goBack();
    await page.getByRole("button", { name: "重新启用" }).click();
    await expect(page.getByText(/此模型新增视觉输入能力/)).toBeVisible();
    await page
      .getByRole("dialog", { name: "启用模型" })
      .getByRole("button", { name: "取消" })
      .click();
    await page.getByRole("tab", { name: "发现与更新" }).click();
    await page.getByRole("button", { name: "审核并启用" }).click();
    const confirmation = page.getByRole("dialog", { name: "启用模型" });
    await expect(
      confirmation.getByText(
        "启用后，选择「全部模型」的 Key 会自动获得此模型。",
      ),
    ).toBeVisible();
    await expect(
      confirmation.getByRole("textbox", { name: "输入费率" }),
    ).toHaveValue("0.20");
    await expect(
      confirmation.getByRole("textbox", { name: "输出费率" }),
    ).toHaveValue("1.20");
    await confirmation
      .getByRole("textbox", { name: "输出费率" })
      .fill("1.234567");
    await confirmation
      .getByRole("checkbox", { name: "low", exact: true })
      .uncheck();
    await confirmation.getByRole("checkbox", { name: "xhigh" }).uncheck();
    await confirmation.getByRole("combobox", { name: "默认档位" }).click();
    await page.getByRole("option", { name: "high", exact: true }).click();
    await expectNoHorizontalOverflow(page);
    await confirmation.getByRole("button", { name: "确认启用" }).click();
    await expect(
      page.getByText("模型已启用，可在 Key 权限中选择。"),
    ).toBeVisible();
    await page
      .getByRole("link", { name: "访问密钥", exact: true })
      .last()
      .click();
    await page.getByRole("button", { name: "查看详情" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("checkbox", { name: "gpt-5.6-luna" }).check();
    await drawer.getByRole("radio", { name: "指定档位" }).check();
    for (const effort of ["medium"]) {
      await drawer
        .getByRole("checkbox", { name: effort, exact: true })
        .uncheck();
    }
    await expect(
      drawer.getByRole("button", { name: "保存修改" }),
    ).toBeInViewport();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({
      path: info.outputPath("key-reasoning.png"),
      animations: "disabled",
    });
    const response = page.waitForResponse(
      (entry) =>
        entry.request().method() === "PUT" &&
        entry.url().endsWith("/api/keys/synthetic-key-0"),
    );
    await drawer.getByRole("button", { name: "保存修改" }).click();
    expect((await response).ok()).toBe(true);
  });
}

test("edits active model rates at microdollar precision and reloads after a conflict", async ({
  page,
}) => {
  await reviewFixture(page);
  await page.setViewportSize({ width: 390, height: 900 });
  const active = {
    id: "demo-sol",
    state: "enabled",
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    inputMicrosPerMillion: 1,
    outputMicrosPerMillion: 500_000_000,
  };
  let revision = 4;
  const document = () => ({
    revision,
    active: [active],
    retired: [{ ...active, id: "demo-retired", state: "retired" }],
    candidates: [],
    imageModels: ["demo-image"],
    account: null,
    fetchedAt: null,
  });
  await page.route("**/api/models", (route) =>
    route.fulfill({ json: document() }),
  );
  await page.route("**/api/accounts", (route) =>
    route.fulfill({ json: { accounts: [], nextCursor: null } }),
  );
  await page.route("**/api/models/rates", async (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataJSON()).toEqual({
      revision,
      model: active.id,
      inputMicrosPerMillion: 1_234_567,
      outputMicrosPerMillion: 0,
    });
    revision++;
    if (revision === 5) {
      active.inputMicrosPerMillion = 2_000_000;
      return route.fulfill({
        status: 409,
        json: { error: { code: "revision_conflict" } },
      });
    }
    active.inputMicrosPerMillion = 1_234_567;
    active.outputMicrosPerMillion = 0;
    await route.fulfill({ json: document() });
  });
  await page.goto("/#/models");
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await expect(
    page.getByText("输入 0.000001 · 输出 500 美元／百万 Token"),
  ).toBeVisible();
  const edit = page.getByRole("button", { name: "编辑费率", exact: true });
  await expect(edit).toHaveCount(1);
  await edit.click();
  const modal = page.getByRole("dialog", { name: "编辑模型费率" });
  const input = modal.getByLabel("输入费率（美元／百万 Token）");
  const output = modal.getByLabel("输出费率（美元／百万 Token）");
  const save = modal.getByRole("button", { name: "保存", exact: true });
  await expect(input).toHaveValue("0.000001");
  await expect(output).toHaveValue("500");
  await expectNoHorizontalOverflow(page);
  await input.clear();
  await expect(save).toBeDisabled();
  await input.fill("1.234567");
  await output.fill("0");
  await save.click();
  await expect(
    modal.getByText("目录已变化，请关闭后重新打开费率编辑。"),
  ).toBeVisible();
  await expect(save).toBeDisabled();
  await modal.getByRole("button", { name: "取消" }).click();
  await edit.click();
  await expect(input).toHaveValue("2");
  await input.fill("1.234567");
  await output.fill("0");
  await save.click();
  await expect(modal).not.toBeVisible();
  await expect(
    page.getByText("输入 1.234567 · 输出 0 美元／百万 Token"),
  ).toBeVisible();
});

test("diagnoses the selected Key's actual catalog and warns before discovery", async ({
  page,
}) => {
  await reviewFixture(page);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.route("**/api/models", (route) =>
    route.fulfill({
      json: {
        revision: 4,
        active: [],
        retired: [],
        candidates: [],
        imageModels: [],
        account: null,
        fetchedAt: null,
      },
    }),
  );
  await page.route(/\/api\/keys(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        keys: [
          {
            id: "key-fixture",
            displayName: "设备 Key",
            principal: "synthetic-device",
            revision: 1,
            enabled: true,
            models: null,
            limits: { tokens: null, active: null },
            createdAtUnixSeconds: 1785000000,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/models/compatibility", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 4,
      key: "key-fixture",
    });
    await route.fulfill({
      json: {
        status: "measured",
        revision: 4,
        keyRevision: 1,
        catalogBytes: 1_048_577,
        automaticLimitBytes: 1_048_576,
        sizeStatus: "over_limit",
        discoveryVersion: "0.180.0",
        discoveryVersionSource: "built_in",
        dataFallbackVersion: "0.180.0",
        dataFallbackVersionSource: "built_in",
        protocol: {
          clientVersion: "0.180.0",
          upstreamTransport: "websocket",
          responses: { http: true, sse: true, websocket: true },
          continuation: {
            previousResponseId: true,
            incrementalTools: true,
            stickyTurnState: true,
          },
          compaction: {
            streamingV2: true,
            compactEndpoint: true,
            websocketPrewarm: true,
          },
          usage: { usageMe: true },
          headerPolicy: "bounded",
        },
        fastRequested: true,
        models: [
          {
            id: "demo-astra",
            profileSource: "discovery",
            snapshot: null,
            reasoningEfforts: ["high"],
            defaultEffort: "high",
            defaultValid: true,
            effortUpdates: true,
            fastAdvertised: null,
            supportedInApi: true,
            pickerVisible: true,
          },
        ],
      },
    });
  });
  await page.goto("/#/models");
  await page.getByRole("tab", { name: "路由诊断" }).click();
  await page.getByRole("button", { name: "检查可见模型" }).click();
  const diagnosticKey = page.getByRole("combobox", { name: "诊断 Key" });
  await expect(diagnosticKey).toHaveAttribute("placeholder", "选择 Key");
  await diagnosticKey.click();
  await page.getByRole("option", { name: "设备 Key" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "目录超过自动发现上限" }),
  ).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: "demo-astra" });
  await expect(row.getByText("默认 high")).toBeVisible();
  await expect(row.getByText("未知", { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("separates Key visibility, fresh discovery, routing and settled outcomes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await reviewFixture(page);
  const [primary, , , secondary] = state.accounts;
  primary.displayName = "主账号";
  secondary.displayName = "备用账号";
  state.accounts.splice(0, state.accounts.length, primary, secondary);
  state.alerts = 0;
  state.keys.splice(2);
  const [device, other] = state.keys;
  Object.assign(device, { displayName: "笔记本" });
  Object.assign(other, { displayName: "平板" });
  const now = Math.floor(Date.now() / 1000);
  const permitted = "synthetic-text",
    denied = "synthetic-other";
  const requests: string[] = [];
  await page.route("**/api/models", (route) =>
    route.fulfill({
      json: {
        revision: 5,
        active: [permitted, denied].map((id) => ({
          id,
          state: "enabled",
          reasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "low",
        })),
        retired: [],
        candidates: [],
        imageModels: [],
        account: null,
        fetchedAt: null,
        observations: {
          [primary.id]: {
            revision: 1,
            observedAt: now - 50,
            models: [permitted],
          },
          [secondary.id]: { revision: 1, observedAt: now - 50, models: [] },
        },
      },
    }),
  );
  await page.route("**/api/models/compatibility", (route) =>
    route.fulfill({
      json: {
        status: "measured",
        revision: 5,
        keyRevision: 1,
        catalogBytes: 9520,
        automaticLimitBytes: 1048576,
        sizeStatus: "within_limit",
        discoveryVersion: "0.180.0",
        discoveryVersionSource: "built_in",
        dataFallbackVersion: "0.180.0",
        dataFallbackVersionSource: "built_in",
        protocol: {
          clientVersion: "0.180.0",
          upstreamTransport: "websocket",
          responses: { http: true, sse: true, websocket: true },
          continuation: {
            previousResponseId: true,
            incrementalTools: true,
            stickyTurnState: true,
          },
          compaction: {
            streamingV2: true,
            compactEndpoint: true,
            websocketPrewarm: true,
          },
          usage: { usageMe: true },
          headerPolicy: "bounded",
        },
        fastRequested: true,
        models: [
          {
            id: permitted,
            profileSource: "discovery",
            snapshot: null,
            reasoningEfforts: ["high"],
            defaultEffort: "high",
            defaultValid: true,
            effortUpdates: true,
            fastAdvertised: true,
            supportedInApi: true,
            pickerVisible: true,
          },
        ],
      },
    }),
  );
  await page.route("**/api/models/preview", (route) => {
    const params = route.request().postDataJSON();
    expect(params).toEqual({
      revision: 5,
      key: device.id,
      model: permitted,
      kind: "text",
      effort: "high",
    });
    requests.push("preview");
    return route.fulfill({
      json: {
        selected: primary.id,
        reason: "only_ready",
        candidates: [
          { id: primary.id, reason: "selected", active: 1, until: null },
          { id: secondary.id, reason: "pacing", active: 0, until: now + 45 },
        ],
      },
    });
  });
  let busy = false;
  await page.route("**/api/usage/model-evidence?*", (route) => {
    expect(
      Object.fromEntries(new URL(route.request().url()).searchParams),
    ).toEqual({ key: device.id, model: permitted });
    requests.push("history");
    return busy
      ? route.fulfill({
          status: 429,
          json: { error: { code: "usage_query_capacity" } },
        })
      : route.fulfill({
          json: {
            asOf: now,
            accounts: [
              {
                id: primary.id,
                successAt: now - 60,
                performance: {
                  requests: 8,
                  succeeded: 7,
                  tokenP95: 354,
                  rateMedian: 62.4,
                  rateLimited: 1,
                },
                failure: {
                  at: now - 200,
                  reason: "overloaded",
                  usagePending: true,
                },
              },
              {
                id: secondary.id,
                successAt: null,
                failure: {
                  at: now - 10,
                  reason: "model_unavailable",
                  usagePending: false,
                },
              },
            ],
          },
        });
  });
  await page.goto("/#/models");
  await page.getByRole("tab", { name: "路由诊断" }).click();
  await page.getByRole("button", { name: "检查可见模型" }).click();
  const select = async (label: string, value: string) => {
    await page.getByRole("combobox", { name: label }).click();
    await page.getByRole("option", { name: value, exact: true }).click();
  };
  await select("诊断 Key", "笔记本");
  const simulate = page.getByRole("button", { name: "模拟新请求" });
  await expect(simulate).toBeEnabled();
  await select("检查模型", denied);
  await expect(simulate).toBeDisabled();
  await expect(page.getByText(/当前没有可用交集/)).toBeVisible();
  await select("检查模型", permitted);
  expect(requests).toEqual([]);
  await simulate.click();
  await expect(page.getByText(/1 \/ 2 个账号可选/)).toBeVisible();
  await expect(page.getByText(/已发现 · 1 条在途/)).toBeVisible();
  await expect(page.getByText(/未列出 · 0 条在途 · 预计至/)).toBeVisible();
  await expect(page.getByText("上游退避中", { exact: true })).toBeVisible();
  await expect(page.getByText(/上游过载 · 用量待核对/)).toBeVisible();
  await expect(
    page.getByText(/成功 87.5% · 限流 1 次 · 首 Token P95 354 ms/),
  ).toBeVisible();
  await expect(page.getByText("失败后已有成功请求")).toBeVisible();
  await expect(page.getByText(/最近失败.*模型不可用/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  busy = true;
  await simulate.click();
  await expect(page.getByText(/近期记录暂不可用/)).toBeVisible();
  await expect(page.getByText(/1 \/ 2 个账号可选/)).toBeVisible();
  await expect(page.getByText(/成功 87.5%/)).toHaveCount(0);
  await expect(page.getByText("失败后已有成功请求")).toHaveCount(0);
  await select("诊断 Key", "平板");
  await expect(simulate).toBeEnabled();
  await expect(page.getByText(/1 \/ 2 个账号可选/)).toHaveCount(0);
  await page.getByTitle("隐藏敏感信息").click();
  await expect(page.getByText("调用诊断", { exact: true })).toHaveCount(0);
  expect(requests.sort()).toEqual(["history", "history", "preview", "preview"]);
});

test("restores a stopped model without a discovery and changes its route", async ({
  page,
}) => {
  await reviewFixture(page);
  const item = {
    id: "demo-offline",
    reasoningEfforts: [],
    defaultReasoningEffort: null,
  };
  let active = false;
  let ids = ["disabled-owner"];
  const directory = () => ({
    revision: active ? 2 : 1,
    active: active ? [{ ...item, state: "enabled", routeAccounts: ids }] : [],
    retired: active
      ? []
      : [{ ...item, state: "retired", account: "disabled-owner" }],
    imageModels: [],
    candidates: [],
    account: null,
    fetchedAt: null,
  });
  await page.route("**/api/accounts", (route) =>
    route.fulfill({
      json: {
        accounts: ["disabled-owner", "ready-owner"].map((id, i) => ({
          id,
          revision: 1,
          credentialVersion: 1,
          mode: i ? "enabled" : "disabled",
          authorization: "ready",
          createdAtUnixSeconds: 1,
        })),
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/models", async (route) => {
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({
        model: item.id,
        enabled: true,
        revision: 1,
        routeAccounts: [],
      });
      active = true;
      ids = [];
    }
    await route.fulfill({ json: directory() });
  });
  await page.route("**/api/models/scope", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      model: item.id,
      revision: 2,
      routeAccounts: ["ready-owner"],
    });
    ids = ["ready-owner"];
    await route.fulfill({ json: { ...directory(), revision: 3 } });
  });
  await page.goto("/#/models");
  await page.getByRole("button", { name: "重新启用" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByText(/暂无可选账号/)).toBeVisible();
  await modal.getByRole("radio", { name: "自动调度" }).check();
  await modal.getByRole("button", { name: "确认启用" }).click();
  await page.getByRole("button", { name: "编辑路由" }).click();
  await modal.getByRole("radio", { name: "指定账号" }).check();
  await expect(modal.getByRole("button", { name: "保存路由" })).toBeDisabled();
  await modal.getByPlaceholder("选择一个或多个账号").click();
  await page.getByRole("option", { name: /ready-owner/ }).click();
  await page.keyboard.press("Escape");
  await modal.getByRole("button", { name: "保存路由" }).click();
  await expect(page.getByText("模型路由已更新。")).toBeVisible();
});

test("replaces only reviewed models and previews single-model recovery", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await reviewFixture(page);
  state.alerts = 0;
  state.keys.splice(4);
  state.keys.forEach((k, i) =>
    Object.assign(k, {
      displayName: "设备" + i,
      models: ["demo-sol"],
      reasoningEfforts: { "demo-sol": [i === 1 ? "low" : "high"] },
    }),
  );
  const [target, old] = state.accounts;
  Object.assign(target, {
    mode: "enabled",
    authorization: "ready",
    displayName: "新账号",
    revision: 1,
  });
  Object.assign(old, { mode: "disabled", displayName: "原账号" });
  const now = Math.floor(Date.now() / 1000);
  const candidateRevision = "00000000-0000-4000-8000-000000000000";
  const previous = {
    id: "demo-sol",
    state: "enabled",
    routeAccounts: [old.id],
    reasoningEfforts: ["high"],
    defaultReasoningEffort: "high",
    inputMicrosPerMillion: 1000000,
    outputMicrosPerMillion: 2000000,
  };
  let revision = 5;
  const data = () => ({
    revision,
    account: target.id,
    candidateAccountRevision: 1,
    candidateModels: [previous.id, "missing"],
    observations: {
      [target.id]: { revision: 1, observedAt: now, models: [previous.id] },
    },
    candidateRevision,
    fetchedAt: now - 720,
    active: [
      { ...previous, routeAccounts: [revision === 6 ? target.id : old.id] },
      { ...previous, id: "missing" },
    ],
    retired: [],
    imageModels: [],
    candidates: [],
    historyCount: revision === 6 ? 1 : 0,
  });
  let reads = 0;
  await page.route("**/api/models/history", (route) => {
    reads++;
    return route.fulfill({
      json: {
        revision,
        history: [
          {
            revision: 5,
            saved: now,
            models: [
              {
                ...previous,
                configuredReasoningEfforts: ["high"],
                configuredDefaultReasoningEffort: "high",
              },
            ],
          },
        ],
      },
    });
  });
  await page.route("**/api/models", (route) => route.fulfill({ json: data() }));
  await page.route("**/api/models/batch", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 5,
      candidateRevision,
      models: [previous.id],
      replaceAccount: old.id,
    });
    revision = 6;
    return route.fulfill({ json: data() });
  });
  await page.route("**/api/models/restore", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 6,
      sourceRevision: 5,
      model: previous.id,
    });
    revision = 7;
    return route.fulfill({ json: data() });
  });
  await page.goto("/#/models");
  await page.getByRole("tab", { name: "路由配置" }).click();
  await page.getByRole("button", { name: "替换路由账号" }).click();
  const select = async (label: string, value: RegExp) => {
    await page.getByRole("combobox", { name: label }).click();
    await page.getByRole("option", { name: value }).click();
  };
  await select("发现账号", /合成账号 3/);
  await expect(page.getByRole("combobox", { name: "待替换账号" })).toHaveCount(
    0,
  );
  await expect(page.getByText(/请先刷新候选/)).toBeVisible();
  await select("发现账号", /新账号/);
  await select("待替换账号", /原账号/);
  await expect(
    page.getByRole("checkbox", { name: "missing", exact: true }),
  ).toBeDisabled();
  await expect(page.getByText(/最新列表未确认/)).toBeVisible();
  await page.getByRole("checkbox", { name: "demo-sol", exact: true }).check();
  for (const [i, reason] of [
    "当前匹配",
    "档位不匹配",
    "已过期",
    "已停用",
  ].entries()) {
    await expect(page.getByText(reason + "（1）· 设备" + i)).toBeVisible();
  }
  await expectNoHorizontalOverflow(page);
  await page.getByRole("button", { name: /确认替换账号/ }).click();
  await expect(page.getByText("已更新 1 个模型。")).toBeVisible();
  expect(reads).toBe(0);
  await page.getByRole("tab", { name: "模型管理" }).click();
  await page.getByRole("button", { name: /配置历史/ }).click();
  await select("变更前版本", /版本 5/);
  expect(reads).toBe(1);
  await select("要恢复的模型", /demo-sol/);
  await expect(
    page
      .getByRole("row", { name: /路由范围.*原账号/ })
      .getByRole("cell")
      .last(),
  ).toHaveText("原账号");
  await expect(
    page.getByRole("row", { name: /推理档位.*跟随模型.*限定/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("row", { name: /默认推理.*自动.*固定/ }),
  ).toBeVisible();
  await expect(page.getByText(/普通请求必须显式指定推理档位/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.getByRole("button", { name: "确认恢复此模型" }).click();
  await expect(page.getByText("已恢复 demo-sol 的配置。")).toBeVisible();
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.getByRole("link", { name: "诊断模型" }).first().click();
  await expect(page.getByText("demo-sol · 当前已启用")).toBeVisible();
});

test("resets disjoint reasoning efforts when reactivating a retired model", async ({
  page,
}) => {
  await reviewFixture(page);
  const candidateRevision = "00000000-0000-4000-8000-000000000000";
  const previous = {
    id: "demo-retired",
    state: "retired",
    reasoningEfforts: ["high"],
    configuredReasoningEfforts: ["high"],
    defaultReasoningEffort: "high",
    configuredDefaultReasoningEffort: "high",
  };
  const update = {
    ...previous,
    supportedReasoningEfforts: ["medium"],
    reasoningEfforts: [],
    profileDefaultReasoningEffort: "medium",
    resetReasoningRequired: true,
  };
  let applied = false;
  await page.route("**/api/models", (route) => {
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({
        model: previous.id,
        revision: 4,
        enabled: true,
        routeAccounts: [],
        candidateRevision,
        resetReasoningSettings: true,
        allowedReasoningEfforts: null,
        defaultReasoningEffort: null,
      });
      applied = true;
    }
    return route.fulfill({
      json: {
        revision: applied ? 5 : 4,
        candidateRevision,
        account: null,
        fetchedAt: null,
        active: applied
          ? [{ ...update, state: "enabled", reasoningEfforts: ["medium"] }]
          : [],
        retired: applied ? [] : [{ ...previous, profileUpdate: update }],
        imageModels: [],
        candidates: [],
      },
    });
  });
  await page.goto("/#/models");
  await page.getByRole("button", { name: "更新资料并启用" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("checkbox", { name: "medium" })).toBeChecked();
  const confirm = dialog.getByRole("button", { name: "确认启用" });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /确认按新资料重置/ }).check();
  await confirm.click();
  await expect(
    page.getByText("模型已启用，可在 Key 权限中选择。"),
  ).toBeVisible();
});

test("keeps conflict feedback across directory refresh and syncs background discovery", async ({
  page,
}) => {
  await page.clock.install();
  await reviewFixture(page);
  let revision = 1,
    reads = 0;
  await page.route("**/api/models", (route) => {
    reads++;
    return route.fulfill({
      json: {
        revision,
        autoDiscovery: true,
        historyCount: revision === 2 ? null : 0,
        observationsDegraded: reads >= 3,
        active: [],
        retired: [],
        candidates: [],
        imageModels: [],
        account: null,
        fetchedAt: null,
      },
    });
  });
  await page.route("**/api/models/discovery", (route) => {
    revision = 2;
    return route.fulfill({
      status: 409,
      json: { error: { code: "conflict" } },
    });
  });
  await page.goto("/#/models");
  await page.getByRole("tab", { name: "发现与更新" }).click();
  await page.getByRole("button", { name: "关闭后台发现" }).click();
  await expect(page.getByText(/配置历史不可用/)).toBeVisible();
  await expect(page.getByText(/配置、账号或候选已变化/)).toBeVisible();
  await page.clock.fastForward(61000);
  await expect(page.getByText(/发现记录无法持久化/)).toBeVisible();
});

test("pauses polling during maintenance and blocks retiring the last model via restore", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2028-02-29T12:00:00Z") });
  await reviewFixture(page);
  const model = {
    id: "only",
    state: "enabled",
    reasoningEfforts: ["high"],
    defaultReasoningEffort: "high",
  };
  const directory = {
    revision: 2,
    autoDiscovery: true,
    historyCount: 1,
    active: [model],
    retired: [],
    candidates: [],
    imageModels: [],
    account: null,
    fetchedAt: null,
  };
  let reads = 0;
  await page.route("**/api/models", (route) => {
    reads++;
    return route.fulfill({ json: directory });
  });
  await page.route("**/api/models/history", (route) =>
    route.fulfill({
      json: {
        revision: 2,
        history: [
          { revision: 1, saved: 100, models: [{ ...model, state: "retired" }] },
        ],
      },
    }),
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/models/discovery", async (route) => {
    await pending;
    await route.fulfill({
      json: { ...directory, revision: 3, autoDiscovery: false },
    });
  });
  await page.goto("/#/models");
  await expect(page.getByRole("button", { name: /配置历史/ })).toBeVisible();
  const ready = await page.evaluate(() => Date.now());
  await page.getByRole("button", { name: /配置历史/ }).click();
  await page.getByRole("combobox", { name: "变更前版本" }).click();
  await page.getByRole("option", { name: /版本 1/ }).click();
  await page.getByRole("combobox", { name: "要恢复的模型" }).click();
  await page.getByRole("option", { name: "only" }).click();
  await expect(page.getByText(/至少保留一个启用/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "确认恢复此模型" }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "发现与更新" }).click();
  // Cross the polling deadline inside the 10-second write timeout.
  await page.clock.fastForward(
    ready + 55000 - (await page.evaluate(() => Date.now())),
  );
  const sent = page.waitForRequest("**/api/models/discovery");
  await page.getByRole("button", { name: "关闭后台发现" }).click();
  await sent;
  try {
    await expect(
      page.getByRole("button", { name: "关闭后台发现" }),
    ).toBeDisabled();
    await page.clock.fastForward(6000);
    expect(reads).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByText("后台发现 · 已关闭")).toBeVisible();
});

test("changing discovery account discards the previous batch selection", async ({
  page,
}) => {
  const start = Date.now();
  await page.clock.setFixedTime(start);
  const state = await reviewFixture(page);
  state.accounts[0].displayName = "来源账号";
  const active = Array.from({ length: 9 }, (_, i) => {
    const model = {
      id: "demo-" + i,
      state: "enabled",
      reasoningEfforts: ["low"],
      defaultReasoningEffort: "low",
      contextWindow: 64000,
    };
    return i < 2
      ? { ...model, profileUpdate: { ...model, contextWindow: 128000 } }
      : model;
  });
  const candidateRevision = "00000000-0000-4000-8000-000000000000";
  const data = {
    revision: 3,
    active,
    retired: [],
    imageModels: [],
    candidates: [],
    account: state.accounts[0].id,
    candidateAccountRevision: 1,
    candidateRevision,
    candidateModels: active.map((m) => m.id),
    fetchedAt: Math.floor(Date.now() / 1000),
  };
  await page.route("**/api/models", (route) => route.fulfill({ json: data }));
  await page.route("**/api/models/batch", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 3,
      candidateRevision,
      models: ["demo-1"],
    });
    return route.fulfill({
      json: {
        ...data,
        revision: 4,
        active: active.map((m) =>
          m.id === "demo-1" && "profileUpdate" in m ? m.profileUpdate : m,
        ),
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto("/#/models");
  await page.getByRole("textbox", { name: "搜索模型" }).fill("demo-8");
  await expect(page.getByText("demo-8", { exact: true })).toBeVisible();
  await expect(page.getByText("demo-1", { exact: true })).toBeHidden();
  await page.getByRole("tab", { name: /发现与更新/ }).click();
  await page.route("**/api/accounts/*/model-candidates", (route) => {
    data.fetchedAt = Math.floor(start / 1000) + 8;
    return route.fulfill({ json: data });
  });
  await page.clock.setFixedTime(start + 8000);
  await page.getByRole("button", { name: "刷新候选" }).click();
  await expect(page.getByText("候选模型已刷新。")).toBeVisible();
  await expect(page.getByText(/上次获取的资料已失效/)).toHaveCount(0);
  const first = page.getByRole("checkbox", { name: "demo-0" });
  await first.check();
  const confirm = page.getByRole("button", { name: /确认更新资料/ });
  await expect(confirm).toBeEnabled();
  const choose = async (name: string) => {
    await page.getByRole("combobox", { name: "发现账号" }).click();
    await page.getByRole("option", { name }).click();
  };
  await choose("合成账号 3");
  await expect(page.getByText(/已切换账号/)).toBeVisible();
  await expect(confirm).toBeHidden();
  await choose("来源账号");
  await expect(first).not.toBeChecked();
  await page.getByRole("checkbox", { name: "demo-1" }).check();
  await confirm.click();
  await expect(page.getByText("已更新 1 个模型。")).toBeVisible();
  await page.getByRole("button", { name: "审核更新" }).click();
  await expect(
    page.getByRole("dialog", { name: "更新模型资料" }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
