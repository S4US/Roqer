import assert from "node:assert/strict";
import test from "node:test";

import { PLAN_RUN_INSTRUCTION, planRunMode } from "./plan-mode";

test("a plan runs read only with no playtest, whatever mode was asked for", () => {
  for (const mode of ["Ask first", "Auto approve", "Full auto", "Read only"] as const) {
    assert.deepEqual(planRunMode(true, mode, true), { approvalMode: "Read only", autoPlaytest: false });
  }
});

test("a run that is not a plan keeps the mode and playtest it asked for", () => {
  assert.deepEqual(planRunMode(false, "Full auto", true), { approvalMode: "Full auto", autoPlaytest: true });
  assert.deepEqual(planRunMode(undefined, "Ask first", false), { approvalMode: "Ask first", autoPlaytest: false });
});

test("the model is told the run is read only and to stop at the plan", () => {
  assert.match(PLAN_RUN_INSTRUCTION, /read only: Roqer refuses every change/);
  assert.match(PLAN_RUN_INSTRUCTION, /Do not carry it out/);
});
