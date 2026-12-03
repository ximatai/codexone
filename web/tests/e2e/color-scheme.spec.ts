import { expect, test } from "./fixtures";
import { expectNoHorizontalOverflow } from "./layout";

test("theme applies before the app loads and persists across reloads", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.route("**/api/session", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: "invalid_admin_credential" } },
    }),
  );
  const root = page.locator("html");
  const credential = page.getByLabel("管理员凭证", { exact: true });
  const toDark = page.getByRole("button", { name: "切换到暗色模式" });
  const toLight = page.getByRole("button", { name: "切换到浅色模式" });

  await page.goto("/#/keys");
  await expect(credential).toBeVisible();
  await expect(root).toHaveAttribute("data-mantine-color-scheme", "light");
  await toDark.click();
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(21, 22, 23)",
  );
  await expect(page.getByRole("banner")).toHaveCSS(
    "background-color",
    "rgb(34, 36, 38)",
  );
  await expect(page.locator("style")).toHaveCount(0);

  // Stop the app entry so only the initial HTML and theme script can set the scheme.
  const entry = "**/assets/index-h-*.js";
  await page.route(entry, (route) => route.abort());
  await page.reload();
  await expect(toLight).toHaveCount(0);
  await expect(root).toHaveAttribute("data-mantine-color-scheme", "dark");
  await expect(root).toHaveCSS("color-scheme", "dark");
  await page.unroute(entry);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(credential).toBeVisible();
  await toLight.focus();
  await page.keyboard.press("Enter");
  await expect(root).toHaveCSS("color-scheme", "light");
  await expectNoHorizontalOverflow(page);
  await page.reload();
  await expect(toDark).toBeVisible();
  await expect(root).toHaveAttribute("data-mantine-color-scheme", "light");
});
