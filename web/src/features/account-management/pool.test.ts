import { expect, it } from "vitest";
import { parse } from "../model-directory/api";
import { availability } from "../model-directory/AvailabilityMatrix";
import { parseAccount } from "./api";
import { available, recoveryEvents } from "./pool";
import { observationFixture } from "./observation.test-data";

function sample() {
  const account = parseAccount({
    id: "demo",
    revision: 3,
    credentialVersion: 1,
    createdAtUnixSeconds: 100,
    mode: "enabled",
    authorization: "ready",
    observability: observationFixture(),
  });
  const directory = parse({
    active: [
      {
        id: "demo-model",
        state: "enabled",
        reasoningEfforts: ["high"],
        defaultReasoningEffort: "high",
      },
    ],
    retired: [],
    candidates: [],
    imageModels: ["demo-image"],
    account: null,
    fetchedAt: null,
    revision: 5,
    observationTtlSeconds: 900,
    observations: {
      demo: { revision: 3, observedAt: 1000, models: ["demo-model"] },
    },
  });
  return { account, directory };
}
it("never presents missing or stale discovery as live support, and respects account pinning", () => {
  const { account, directory } = sample();
  const label = (t: number, model = "demo-model") =>
    availability(directory, account, model, t)[0];
  expect(label(1100)).toBe("已发现");
  expect(label(999)).toContain("未核实");
  expect(label(1900)).toContain("未核实");
  expect(label(1100, "demo-image")).toContain("未核实");
  account.revision++;
  expect(label(1100)).toContain("未核实");
  directory.active[0].account = "other-demo";
  expect(label(1100)).toBe("固定至其他账号");
});
it("orders future cooldowns and quota windows, flags expired evidence, and excludes past events", () => {
  const { account, directory } = sample();
  const obs = account.observability!;
  obs.health.cooldowns = [
    { model: "demo-model", untilUnixSeconds: 1400, failure: "rate_limited" },
  ];
  obs.quota.limits[0].primary!.usedPercent = 100;
  expect(available(account)).toBe(false);
  expect(availability(directory, account, "demo-model", 1300)[0]).toContain(
    "冷却至",
  );
  expect(
    recoveryEvents([account], 1300, obs.receivedAt).map((e) => e.at),
  ).toEqual([1400, 2000]);
  account.mode = "draining";
  const pending = recoveryEvents([account], 1400, obs.receivedAt + 300_000);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({
    at: 2000,
    stale: true,
    blocked: "排空中",
  });
  expect(recoveryEvents([account], 2000)).toEqual([]);
});
