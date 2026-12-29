import type { Model } from "./api";

export function discoveredImageCapableModels(models: Model[]): Model[] {
  return models.filter(
    (model, index, all) =>
      model.imageGeneration &&
      all.findIndex((candidate) => candidate.id === model.id) === index,
  );
}
