import { expect, it } from "vitest";
import { discoveredImageCapableModels } from "./image-capability";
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
