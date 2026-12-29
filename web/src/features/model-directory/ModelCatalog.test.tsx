import { expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { render } from "../../../tests/render";
import { ModelCatalog } from "./ModelCatalog";
import type { Directory, Model } from "./api";

const capable: Model = {
  id: "gpt-6.1-sol",
  state: "enabled",
  reasoningEfforts: [],
  defaultReasoningEffort: null,
  imageGeneration: true,
};

function directory(overrides: Partial<Directory> = {}): Directory {
  return {
    active: [capable],
    retired: [],
    candidates: [],
    imageModels: [],
    account: null,
    fetchedAt: null,
    revision: 1,
    ...overrides,
  };
}

function renderCatalog(value: Directory) {
  return render(
    <ModelCatalog
      directory={value}
      row={(model) => <span key={model.id}>{model.id}</span>}
      busy={false}
    />,
  );
}

it("explains the missing service image mapping when discovery reports image capability", () => {
  renderCatalog(directory());
  expect(
    screen.getByRole("alert", {
      name: "发现图片能力，但服务尚未配置图片模型",
    }),
  ).toHaveTextContent("gpt-6.1-sol");
});

it("does not show the setup prompt after a service image model is configured", () => {
  renderCatalog(directory({ imageModels: ["gpt-image-2"] }));
  expect(
    screen.queryByRole("alert", {
      name: "发现图片能力，但服务尚未配置图片模型",
    }),
  ).not.toBeInTheDocument();
});

it("does not show the setup prompt when discovery reports no image capability", () => {
  renderCatalog(
    directory({
      active: [{ ...capable, imageGeneration: false }],
    }),
  );
  expect(
    screen.queryByRole("alert", {
      name: "发现图片能力，但服务尚未配置图片模型",
    }),
  ).not.toBeInTheDocument();
});

it("offers manual image setup after a completed discovery without a capability declaration", () => {
  renderCatalog(
    directory({
      active: [{ ...capable, imageGeneration: undefined }],
      candidateModels: ["gpt-6.1-sol"],
      account: "synthetic-account",
      fetchedAt: 1_785_000_000,
    }),
  );
  expect(
    screen.getByRole("alert", { name: "未声明图片能力，但可以手动配置" }),
  ).toHaveTextContent("上游未返回能力声明，请确认订阅权限");
  expect(
    screen.getByRole("button", { name: "手动配置图片能力" }),
  ).toBeInTheDocument();
});
