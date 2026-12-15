import { screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { render } from "../../../tests/render";
import { parseUsage } from "./api";
import { UsageDetail } from "./UsageDetail";
import { reportFixture } from "./usage.test-data";

it("shows an inherited Persistent selection separately from the pinned request baseline", async () => {
  const fixture = reportFixture();
  const continuation = {
    ...fixture.rows[0],
    requestMetadataRecorded: true,
    reasoningEffort: "low",
  };
  const detail = parseUsage({
    ...fixture,
    rows: [{ ...continuation, selectedReasoningEffort: "disabled" }],
  }).rows[0];
  const { rerender } = render(
    <UsageDetail detail={detail} onClose={() => {}} />,
  );
  const dialog = within(
    await screen.findByRole("dialog", { name: "请求详情" }),
  );
  expect(
    dialog.getByText("请求顶层推理强度").nextElementSibling,
  ).toHaveTextContent(/^low$/);
  expect(
    dialog.getByText("本轮选中推理强度").nextElementSibling,
  ).toHaveTextContent("Persistent（disabled）");
  expect(dialog.queryByText("实际推理强度")).toBeNull();

  const legacy = parseUsage({ ...fixture, rows: [continuation] }).rows[0];
  rerender(<UsageDetail detail={legacy} onClose={() => {}} />);
  expect(
    dialog.getByText("本轮选中推理强度").nextElementSibling,
  ).toHaveTextContent("未记录");
});
