/**
 * Plan first: a run that inspects the place and proposes a plan, changing
 * nothing, which the user then carries out with one click.
 *
 * The "changing nothing" is Roqer's, not the model's: the main process runs a
 * plan with the Read only approval mode whatever the window asked for, so the
 * engine refuses every change to the place. The instruction below only tells
 * the model what to do with that.
 */

/** Put beside the user's words in a plan run. */
export const PLAN_RUN_INSTRUCTION = [
  "[Roqer: plan first] The user wants a plan before anything changes. This run is read only: Roqer refuses every change to the place, so do not try one.",
  "Inspect what you need, then reply with the plan: the steps in order; for each, what it will change (scripts, instances, assets, settings) and how; what you will check afterwards to know it worked; and any risk, or any question only the user can answer.",
  "Keep it concrete enough to carry out as written. Do not carry it out: the user reads it and then runs it with a button, or replies to change it.",
].join(" ");

/** What the "Run this plan" button sends as the user's message. */
export const RUN_PLAN_PROMPT = "Carry out the plan you just proposed, as written.";

/**
 * The approval mode and playtest switch a run starts with: a plan's are read
 * only and off, whatever was asked for, since a plan changes nothing and has
 * no change for a playtest to check.
 */
export function planRunMode<Mode extends string>(
  plan: boolean | undefined, approvalMode: Mode, autoPlaytest: boolean,
): { approvalMode: Mode | "Read only"; autoPlaytest: boolean } {
  return plan === true ? { approvalMode: "Read only", autoPlaytest: false } : { approvalMode, autoPlaytest };
}
