import assert from "node:assert/strict";
import test from "node:test";

import { effortAtSliderPosition, effortSliderPosition } from "./composer-menus";

const efforts = [
  { reasoningEffort: "low" as const },
  { reasoningEffort: "high" as const },
  { reasoningEffort: "xhigh" as const },
];

test("the reasoning slider selects only the current model's offered levels", () => {
  assert.equal(effortSliderPosition(efforts, "high"), 1);
  assert.equal(effortAtSliderPosition(efforts, 2), "xhigh");
  assert.equal(effortAtSliderPosition(efforts, -1), undefined);
  assert.equal(effortAtSliderPosition(efforts, 3), undefined);
});
