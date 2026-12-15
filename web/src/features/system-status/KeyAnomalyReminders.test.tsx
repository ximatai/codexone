import { screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { render } from "../../../tests/render";
import { KeyAnomalyReminders } from "./KeyAnomalyReminders";

test("discards the previous baseline when fresh reads resume within the maximum sample gap", () => {
  const start = 86400;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  const panel = (index: number, age = 0) => {
    const at = start + index * 300;
    return (
      <KeyAnomalyReminders
        report={{
          startUnixSeconds: start,
          endUnixSeconds: start * 2,
          timezone: "UTC",
          businessDay: { offsetMinutes: 0 },
          keys: [],
        }}
        sampledAt={at}
        now={at + age}
      />
    );
  };

  try {
    const view = render(panel(0));
    for (let index = 1; index <= 12; index++) view.rerender(panel(index));
    expect(screen.getByText("Key 活动样本不足，暂不判断异常。")).toBeVisible();

    view.rerender(panel(12, 46));
    expect(screen.getByText(/正在积累本页观测/)).toBeVisible();
    view.rerender(panel(13));
    expect(screen.getByText(/正在积累本页观测/)).toBeVisible();
    expect(screen.queryByText("Key 活动样本不足，暂不判断异常。")).toBeNull();
  } finally {
    clock.mockRestore();
  }
});
