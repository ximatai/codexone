import type { Model } from "./api";

export type ImageCapabilityDraft = {
  model: string;
  inputUSD: number | string;
  outputUSD: number | string;
  concurrency: number | string;
};

export function discoveredImageCapableModels(models: Model[]): Model[] {
  return models.filter(
    (model, index, all) =>
      model.imageGeneration &&
      all.findIndex((candidate) => candidate.id === model.id) === index,
  );
}

export function imageCapabilityConfig(draft: ImageCapabilityDraft) {
  const input = Number(draft.inputUSD);
  const output = Number(draft.outputUSD);
  const concurrency = Number(draft.concurrency);
  return {
    imageConcurrency: concurrency,
    imageGeneration: {
      defaultModel: draft.model.trim(),
      models: [
        {
          id: draft.model.trim(),
          inputMicrosPerMillion: Math.round(input * 1_000_000),
          outputMicrosPerMillion: Math.round(output * 1_000_000),
        },
      ],
    },
  };
}

export function imageCapabilityConfigText(draft: ImageCapabilityDraft) {
  return JSON.stringify(imageCapabilityConfig(draft), null, 2);
}

export function imageCapabilityDraftError(draft: ImageCapabilityDraft) {
  const model = draft.model.trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(model))
    return "图片模型 ID 只能包含字母、数字、点、下划线、冒号和连字符。";
  for (const [value, label] of [
    [draft.inputUSD, "输入费率"],
    [draft.outputUSD, "输出费率"],
  ] as const) {
    if (
      value === "" ||
      !Number.isFinite(Number(value)) ||
      Number(value) < 0 ||
      Number(value) > 500
    )
      return `${label}必须在 0 到 500 美元 / 百万单位之间。`;
  }
  if (
    draft.concurrency === "" ||
    !Number.isInteger(Number(draft.concurrency)) ||
    Number(draft.concurrency) < 1 ||
    Number(draft.concurrency) > 8
  )
    return "并发数必须是 1 到 8 之间的整数。";
  return null;
}
