import assert from "node:assert/strict";
import test from "node:test";

import type { CustomConnectionView } from "../shared/custom-providers";
import { endpointDetail, PRESETS, withPreset } from "./custom-connections";

const endpoint = (changes: Partial<CustomConnectionView>): CustomConnectionView => ({
  id: "conn-1",
  name: "OpenRouter",
  format: "openai",
  baseUrl: "https://openrouter.ai/api/v1",
  models: [{ id: "google/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", images: true, efforts: [] }],
  hasKey: true,
  ...changes,
});

test("an endpoint's row names its host and models, and a missing key only when one is needed", () => {
  assert.equal(endpointDetail(endpoint({})), "openrouter.ai · 1 model");
  assert.equal(endpointDetail(endpoint({ models: [] })), "openrouter.ai · no models yet");
  // A saved key is the normal state, so only its absence is said.
  assert.equal(endpointDetail(endpoint({ hasKey: false })), "openrouter.ai · 1 model · no key");
  // A server on this computer takes no key, so its absence is not a problem.
  assert.equal(endpointDetail(endpoint({ hasKey: false, baseUrl: "http://localhost:11434/v1" })), "localhost:11434 · 1 model");
});

test("choosing a preset fills in its endpoint and leaves a key typed for another behind", () => {
  const preset = (name: string) => {
    const found = PRESETS.find((entry) => entry.name === name);
    assert.ok(found, `no ${name} preset`);
    return found;
  };
  const typed = {
    name: "OpenRouter", format: "openai" as const, baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-1234567890", removeKey: false, hasKey: false, models: [],
  };
  const moved = withPreset(typed, preset("TrustedRouter"));
  assert.deepEqual(
    [moved.name, moved.format, moved.baseUrl, moved.apiKey],
    ["TrustedRouter", "openai", "https://api.trustedrouter.com/v1", ""],
  );
  // Choosing the same preset again changes nothing the person typed.
  assert.equal(withPreset(typed, preset("OpenRouter")).apiKey, "sk-or-1234567890");
  assert.equal(withPreset({ ...typed, name: "Work" }, preset("TrustedRouter")).name, "Work");
});
