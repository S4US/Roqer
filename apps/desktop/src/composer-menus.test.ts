import assert from "node:assert/strict";
import test from "node:test";

import {
  effortAtSliderPosition,
  effortLabel,
  effortSliderPosition,
  effortSliderRatio,
  effortStopLabel,
} from "./composer-menus";

const efforts = [
  { reasoningEffort: "low" as const },
  { reasoningEffort: "high" as const },
  { reasoningEffort: "xhigh" as const },
];

test("the reasoning slider selects only the current model's offered levels", () => {
  assert.equal(effortSliderPosition(efforts, "high"), 1);
  assert.equal(effortSliderPosition(efforts, "medium"), 0);
  assert.equal(effortAtSliderPosition(efforts, 2), "xhigh");
  assert.equal(effortAtSliderPosition(efforts, -1), undefined);
  assert.equal(effortAtSliderPosition(efforts, 3), undefined);
  assert.equal(effortAtSliderPosition(efforts, 1.5), undefined);
});

test("the slider ratio spans the full track and handles single-level models", () => {
  assert.equal(effortSliderRatio(0, 1), 0);
  assert.equal(effortSliderRatio(0, 3), 0);
  assert.equal(effortSliderRatio(1, 3), 0.5);
  assert.equal(effortSliderRatio(2, 3), 1);
  assert.equal(effortSliderRatio(-2, 4), 0);
  assert.equal(effortSliderRatio(9, 4), 1);
});

test("stop labels stay full for short lists and tighten when four or more share the row", () => {
  assert.equal(effortLabel("xhigh"), "Extra high");
  assert.equal(effortStopLabel("xhigh", 3), "Extra high");
  assert.equal(effortStopLabel("medium", 3), "Medium");
  assert.equal(effortStopLabel("minimal", 3), "Minimal");
  assert.equal(effortStopLabel("xhigh", 4), "Extra");
  assert.equal(effortStopLabel("medium", 5), "Med");
  assert.equal(effortStopLabel("minimal", 6), "Min");
  assert.equal(effortStopLabel("ultra", 6), "Ultra");
});
