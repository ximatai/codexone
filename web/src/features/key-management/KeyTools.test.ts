import { expect, it } from "vitest";
import { configuration } from "./KeyTools";
it("writes the authorized model and environment key into a credential-free Codex configuration", () => {
  const snippet = configuration(
    "https://gateway.example.invalid/backend-api/codex/",
    "demo-sol",
    "high",
  );
  expect(snippet).toContain('model = "demo-sol"');
  expect(snippet).toContain('model_reasoning_effort = "high"');
  expect(snippet).toContain('env_key = "CODEXONE_API_KEY"');
  expect(snippet).toContain(
    'base_url = "https://gateway.example.invalid/backend-api/codex"',
  );
  expect(snippet).toContain("supports_websockets = true");
  expect(configuration("http://127.0.0.1:18080", "demo")).not.toBeNull();
  expect(configuration("http://[::1]:18080", "demo")).not.toBeNull();
});
it("refuses embedded credentials, parser-normalized paths, public HTTP and multiline model values", () => {
  for (const value of [
    "http://example.invalid",
    "https://demo@gateway.example.invalid",
    "https://example.invalid/?fixture",
    "https://example.invalid/#fixture",
    "https://example.invalid/other/..",
    "https:example.invalid",
    "https://example.invalid\\demo",
    "http://127.1",
    "http://0x7f000001",
    "https://example.invalid:0/private",
  ])
    expect(configuration(value, "demo")).toBeNull();
  expect(
    configuration("https://gateway.example.invalid", 'abc"\nextra=1'),
  ).toBeNull();
  expect(
    configuration(
      "https://gateway.example.invalid",
      "demo",
      'high"\nmodel="other',
    ),
  ).toBeNull();
});
