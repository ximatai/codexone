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

it("only emits same-origin CLI usage for opted-in keys", () => {
  const origin = "https://gateway.example.invalid:8443/backend-api/codex";
  expect(configuration(origin, "synthetic")).not.toContain("usage_url");
  expect(
    configuration(origin, "synthetic", null, { cliUsage: true }),
  ).toContain('usage_url = "https://gateway.example.invalid:8443/v1/usage/me"');
  expect(
    configuration("https://bad.example.invalid/?key=x", "synthetic", null, {
      cliUsage: true,
    }),
  ).toBeNull();
});
it("requires HTTPS outside loopback for the CLI usage endpoint", () => {
  expect(
    configuration("http://192.168.1.10:18080", "m", null, { cliUsage: true }),
  ).not.toContain("usage_url");
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    expect(
      configuration("http://" + host + ":18080", "m", null, { cliUsage: true }),
    ).toContain("usage_url = ");
  }
});

it("keeps opt-in CLI spend on an HTTP-only gateway without requesting a WebSocket", () => {
  const snippet = configuration("http://127.0.0.1:18080", "demo", null, {
    cliUsage: true,
    supportsWebsockets: false,
  });
  expect(snippet).toContain("supports_websockets = false");
  expect(snippet).toContain('usage_url = "http://127.0.0.1:18080/v1/usage/me"');
});
