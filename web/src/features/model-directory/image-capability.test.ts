import { expect, it } from "vitest";
import {
  discoveredImageCapableModels,
  imageCapabilityConfigText,
  imageCapabilityDraftError,
} from "./image-capability";
import type { Model } from "./api";

const model = (id: string, imageGeneration?: boolean): Model => ({
  id,
  state: "enabled",
  reasoningEfforts: [],
  defaultReasoningEffort: null,
  imageGeneration,
});

it("keeps unique discovered image-capable models in first-seen order", () => {
  expect(
    discoveredImageCapableModels([
      model("text-only"),
      model("image-model", true),
      model("image-model", true),
      model("other-image-model", true),
    ]).map((item) => item.id),
  ).toEqual(["image-model", "other-image-model"]);
});

it("renders a private pool configuration fragment with integer micro-rates", () => {
  expect(
    imageCapabilityConfigText({
      model: "gpt-image-2",
      inputUSD: 5,
      outputUSD: 30,
      concurrency: 2,
    }),
  ).toContain('"inputMicrosPerMillion": 5000000');
  expect(
    imageCapabilityConfigText({
      model: "gpt-image-2",
      inputUSD: 5,
      outputUSD: 30,
      concurrency: 2,
    }),
  ).toContain('"defaultModel": "gpt-image-2"');
});

it("rejects unsafe model IDs and out-of-range values", () => {
  expect(
    imageCapabilityDraftError({
      model: "gpt/image-2",
      inputUSD: 5,
      outputUSD: 30,
      concurrency: 2,
    }),
  ).toMatch(/模型 ID/);
  expect(
    imageCapabilityDraftError({
      model: "gpt-image-2",
      inputUSD: 501,
      outputUSD: 30,
      concurrency: 2,
    }),
  ).toMatch(/输入费率/);
});
