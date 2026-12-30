import { expectNoHorizontalOverflow } from "./layout";
import { expect, test, gotoUsage } from "./fixtures";
import { mkdir } from "node:fs/promises";
import { reportFixture } from "../../src/features/usage/usage.test-data";

test("usage filters, cursor pages and request drawer stay usable on desktop and mobile", async ({
  page,
}) => {
  const now = new Date("2026-10-31T23:41:00Z");
  const presetEnd = Date.parse("2026-10-31T23:00:00Z") / 1000;
  const legacyPrincipal = "legacy-p-synthetic";
  const isPresetQuery = (url: URL) =>
    url.pathname === "/api/usage" &&
    url.searchParams.get("start") === String(presetEnd - 86400) &&
    url.searchParams.get("end") === String(presetEnd);
  let releasePresetRead!: () => void;
  const presetRead = new Promise<void>((resolve) => {
    releasePresetRead = resolve;
  });
  let authenticated = false;
  const queries: URL[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/session") {
      if (route.request().method() === "POST") authenticated = true;
      return route.fulfill({
        status: authenticated ? 200 : 401,
        json: authenticated
          ? { authenticated: true, csrf: "ac1_" + "a".repeat(43) }
          : { error: { code: "unauthorized" } },
      });
    }
    if (url.pathname === "/api/accounts")
      return route.fulfill({
        json: {
          accounts: [
            {
              id: "slot-002",
              displayName: "工作站 2",
              revision: 1,
              credentialVersion: 1,
              mode: "enabled",
              authorization: "ready",
              createdAtUnixSeconds: 1,
            },
          ],
          nextCursor: null,
        },
      });
    if (url.pathname === "/api/usage/options")
      return route.fulfill({
        json: {
          keys: ["alpha", "beta"],
          keyOptions: [
            { id: "alpha", principal: "合成团队" },
            {
              id: "beta",
              principal: null,
              displayName: "合成工具",
              archived: true,
            },
          ],
          models: ["synthetic-text"],
          failures: ["rate_limited"],
        },
      });
    if (url.pathname === "/api/usage") {
      expect(url.searchParams.get("limit")).toBe("10");
      queries.push(url);
      if (isPresetQuery(url)) await presetRead;
      const report = reportFixture();
      const filteredByKey = url.searchParams.has("key");
      return route.fulfill({
        json: {
          ...report,
          keyTokens: filteredByKey
            ? null
            : [
                {
                  keyID: "alpha",
                  inputTokens: "10000000",
                  outputTokens: "2000000",
                  incomplete: false,
                },
                {
                  keyID: "beta",
                  inputTokens: "3000000",
                  outputTokens: "1000000",
                  incomplete: true,
                },
              ],
          totals: {
            ...report.totals,
            failed: 1,
            averageFirstEventMilliseconds: 12,
            p95FirstEventMilliseconds: 20,
            averageTotalMilliseconds: 34,
            metrics: {
              ...report.totals.metrics,
              inputTokens: "13000000",
              outputTokens: "3000000",
              estimatedMicros: "250000",
            },
          },
          rows: report.rows.map((row) => ({
            ...row,
            ...(row.requestID === "request-first"
              ? {
                  accountID: "slot-002",
                  routingReason: "least_active",
                  sessionChange: "rate_limit",
                  outcome: "failed",
                  failure: "indeterminate",
                  upstreamIncompleteReason: "max_output_tokens",
                }
              : {}),
            displayName: filteredByKey ? null : "合成团队",
            principal: legacyPrincipal,
            firstEventMilliseconds: 12,
            totalMilliseconds: 34,
          })),
        },
      });
    }
    return route.fulfill({
      status: 404,
      json: { error: { code: "synthetic_not_found" } },
    });
  });
  await mkdir("../artifacts/ui-phase2", { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoUsage(page, now);
  await page
    .getByLabel("管理员凭证", { exact: true })
    .fill("synthetic-admin-only");
  await page.getByRole("button", { name: "登录管理台" }).click();
  await expect(
    page.getByRole("heading", { name: "用量与诊断", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("第 1 页", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/page=1/);
  const keyShare = page.getByRole("region", { name: "Key 用量占比" });
  const teamShare = keyShare
    .getByRole("listitem")
    .filter({ hasText: "合成团队" });
  const archivedShare = keyShare
    .getByRole("listitem")
    .filter({ hasText: "合成工具 · 已归档" });
  await expect(teamShare).toContainText("0.12 亿");
  await expect(archivedShare).toContainText("≥ 400 万");
  const archivedSector = keyShare.locator(".recharts-pie-sector path").last();
  const keyTooltip = keyShare.getByRole("tooltip", { includeHidden: true });
  await archivedSector.hover({ position: { x: 40, y: 40 } });
  await expect(keyTooltip).toContainText("合成工具 · 已归档");
  await expect(keyTooltip).toContainText("≥ 400 万 Token");
  await expect(keyTooltip).toContainText("25%");
  const privacyToggle = page.getByRole("button", { name: "截图隐私模式" });
  await privacyToggle.click();
  await archivedSector.hover({ position: { x: 40, y: 40 } });
  await expect(keyTooltip).toContainText("≥ 400 万 Token");
  await expect(keyTooltip).toContainText("25%");
  await expect(keyTooltip.getByLabel("已隐藏")).toBeVisible();
  await expect(keyShare.getByText("合成工具", { exact: false })).toHaveCount(0);
  await privacyToggle.click();
  const method = page.getByRole("button", { name: "统计口径" });
  const methodInfo = page.getByRole("dialog", { name: "统计口径" });
  await expect(methodInfo).toBeHidden();
  await method.press("Enter");
  await expect(methodInfo).toContainText("仅用于诊断");
  await expect(methodInfo).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(methodInfo).toBeHidden();
  await expect(method).toBeFocused();
  const presetButton = page.getByRole("button", { name: "最近 24 小时" });
  const presetResponse = page.waitForResponse((response) =>
    isPresetQuery(new URL(response.url())),
  );
  await presetButton.click();
  await expect.poll(() => queries.some(isPresetQuery)).toBe(true);
  // Dispatch is not completion: the applied preset must wait for the response.
  await expect(presetButton).toBeDisabled();
  await expect(presetButton).toHaveAttribute("aria-pressed", "false");
  releasePresetRead();
  const response = await presetResponse;
  await expect(presetButton).toBeEnabled();
  await expect(presetButton).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: "自定义", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
  const firstStart = new URL(response.url()).searchParams.get("start");
  const nextPageResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return isPresetQuery(url) && url.searchParams.has("after");
  });
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(page.getByText("第 2 页", { exact: true })).toBeVisible();
  const nextPage = new URL((await nextPageResponse).url());
  await expect(teamShare).toContainText("75%");
  expect(nextPage.searchParams.get("after")).toBe("synthetic_cursor");
  expect(nextPage.searchParams.get("start")).toBe(firstStart);
  await page.getByText("更多筛选", { exact: true }).click();
  await page.getByRole("combobox", { name: "执行模式", exact: true }).click();
  await page.getByRole("option", { name: "压缩", exact: true }).click();
  await page.getByRole("button", { name: "查询用量", exact: true }).click();
  await expect
    .poll(() => queries.at(-1)?.searchParams.get("mode"))
    .toBe("compact");
  await expect(page.getByText("第 1 页", { exact: true })).toBeVisible();
  await page.getByText("更多筛选", { exact: true }).click();
  await page.getByRole("button", { name: "自定义", exact: true }).click();
  await expect(page.getByLabel("起始日（UTC）")).toBeVisible();
  await page.getByRole("button", { name: "自定义", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "执行模式" })).toBeHidden();
  await page.screenshot({
    path: "../artifacts/ui-phase2/usage-1440.png",
  });
  await page.locator(".usage-table tbody tr").first().click();
  const drawer = page.getByRole("dialog", { name: "请求详情" });
  await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
  await expect(drawer).toContainText("request-first");
  await expect(drawer).toContainText("工作站 2");
  await expect(drawer).toContainText("在途请求最少");
  await expect(drawer).toContainText("原账号触发限流，仍在冷却中");
  await expect(drawer).toContainText("上游未完成 · 达到输出限制");
  await expect(drawer).toContainText("合成团队");
  const originalPrincipal = drawer.getByText(legacyPrincipal, { exact: true });
  await expect(originalPrincipal).toBeHidden();
  await expect(drawer.getByText("alpha", { exact: true })).toBeHidden();
  const keyIdentifiers = drawer.getByText("Key 标识", { exact: true });
  await keyIdentifiers.click();
  await expect(originalPrincipal).toBeVisible();
  await expect(drawer.getByText("alpha", { exact: true })).toBeVisible();
  await keyIdentifiers.click();
  await expect(drawer).toContainText("首事件耗时");
  await expect(drawer).toContainText("总耗时");
  await page.waitForTimeout(300);
  await page.screenshot({
    path: "../artifacts/ui-phase2/usage-detail-1440.png",
  });
  await drawer.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(drawer).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectNoHorizontalOverflow(page);
  await page.screenshot({
    path: "../artifacts/ui-phase2/usage-390.png",
  });
  await method.click();
  await expect(methodInfo).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await keyShare.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "../artifacts/ui-phase2/usage-key-share-390.png",
  });
  await page.getByRole("combobox", { name: "Key 主体" }).click();
  await page.getByRole("option", { name: "合成团队", exact: true }).click();
  await page.getByRole("button", { name: "查询用量", exact: true }).click();
  await expect(keyShare).toBeHidden();
  const requestRow = page.locator(".usage-table tbody tr").first();
  await requestRow.click();
  await expect(drawer.getByText("未命名 Key", { exact: true })).toBeVisible();
  await expect(drawer).toContainText("原账号触发限流");
  await expectNoHorizontalOverflow(page);
  await expect(originalPrincipal).toBeHidden();
  await keyIdentifiers.click();
  await expect(originalPrincipal).toBeVisible();
  await drawer.getByRole("button", { name: "关闭", exact: true }).click();
  await privacyToggle.click();
  await requestRow.click();
  await expect(drawer.getByLabel("已隐藏").first()).toBeVisible();
  await expect(drawer).not.toContainText("工作站 2");
  await expect(drawer).not.toContainText("换号原因");
  await expect(keyIdentifiers).toHaveCount(0);
  await expect(originalPrincipal).toHaveCount(0);
});
