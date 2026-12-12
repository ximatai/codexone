import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderPrivate } from "../../../tests/render";
import * as api from "../../shared/management";
import { PrivacyMask } from "../../shared/privacy-mask";
import { versionComparison } from "./maintenance-api";
import { SystemMaintenance } from "./SystemMaintenance";
vi.mock("../../shared/management", async (original) => ({
  ...(await original<typeof api>()),
  fetchSession: vi.fn(),
  request: vi.fn(),
}));
afterEach(() => vi.clearAllMocks());

function setup(masked = false) {
  vi.mocked(api.fetchSession).mockResolvedValue({ csrf: "synthetic-csrf" });
  let adminPaused = false;
  vi.mocked(api.request).mockImplementation(async (path, opts) => {
    if (path === "/api/runtime/storage")
      return {
        pressure: "normal",
        coreAvailable: true,
        admissionAllowed: true,
        optionalWorkAllowed: true,
        databaseBytes: 1048576,
        backup: {
          enabled: true,
          retainedCount: 2,
          lastSuccessUnixSeconds: 1200,
          extra: "private-fixture",
        },
        path: "private-fixture",
        observedFDs: 40,
      };
    if (path === "/api/runtime/check-update") return { tag: "v1.26.65" };
    if (opts?.method === "PUT")
      adminPaused = (opts.body as { enabled: boolean }).enabled;
    return {
      schemaVersion: 19,
      uptimeSeconds: 3700,
      version: "1.26.65-rc.1",
      revision: "b".repeat(40),
      drain: {
        hostPaused: true,
        adminPaused,
        pending: 0,
        account: "private-fixture",
      },
      requestID: "private-fixture",
    };
  });
  return renderPrivate(
    <PrivacyMask.Provider value={masked}>
      <SystemMaintenance />
    </PrivacyMask.Provider>,
  );
}

it("keeps a host hold after cancelling, pausing and resuming from the console", async () => {
  setup();
  fireEvent.click(await screen.findByRole("button", { name: "进入维护" }));
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(
    vi.mocked(api.request).mock.calls.every(([, opts]) => !opts?.method),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "进入维护" }));
  fireEvent.click(screen.getByRole("button", { name: "确认暂停" }));
  const resume = await screen.findByRole("button", { name: "解除管理台暂停" });
  await waitFor(() => expect(resume).toBeEnabled());
  fireEvent.click(resume);
  expect(await screen.findByRole("button", { name: "进入维护" })).toBeVisible();
  expect(screen.getByText("已排空")).toBeVisible();
  expect(api.request).toHaveBeenCalledWith("/api/runtime/maintenance", {
    method: "PUT",
    body: { enabled: false },
    csrf: "synthetic-csrf",
  });
});

it("queries releases on demand and copies a bounded report with unknown verification after restart", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    setup();
    expect(await screen.findByText("尚未校验")).toBeVisible();
    expect(
      vi
        .mocked(api.request)
        .mock.calls.some(([path]) => path.includes("check-update")),
    ).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "检查更新" }));
    expect(
      await screen.findByRole("link", { name: "v1.26.65" }),
    ).toHaveAttribute(
      "href",
      "https://github.com/ximatai/codexone/releases/tag/v1.26.65",
    );
    expect(api.request).toHaveBeenCalledWith("/api/runtime/check-update", {
      method: "POST",
      body: {},
      csrf: "synthetic-csrf",
    });
    fireEvent.click(screen.getByRole("button", { name: "复制脱敏报告" }));
    expect(await screen.findByText("已复制脱敏报告")).toBeVisible();
    const report = writeText.mock.calls[0][0];
    expect(JSON.parse(report)).toMatchObject({
      schemaVersion: 19,
      backup: { verifiedThisRun: null, retainedCount: 2 },
      storage: { databaseBytes: 1048576 },
    });
    expect(report).not.toMatch(/private-fixture|csrf|observedFDs|requestID/);
  } finally {
    if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});
it("honours privacy masking and compares numeric releases including candidates", async () => {
  setup(true);
  expect(await screen.findByText("尚未校验")).toBeVisible();
  expect(screen.getByRole("button", { name: "复制脱敏报告" })).toBeDisabled();
  expect(versionComparison("1.26.9", "v1.26.10")).toBe("有新版本");
  expect(versionComparison("1.26.65-rc.1", "v1.26.65")).toBe("已发布正式版");
  expect(versionComparison("1.26.65-rc.1", "v1.26.64")).toContain("领先");
});
