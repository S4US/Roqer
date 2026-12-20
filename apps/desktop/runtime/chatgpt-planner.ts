import type { Planner, PlannerContext, SteerNote } from "./run-engine";
import { noteText, takeNotes, withPictures } from "./steer-notes";
import type { RunUsage } from "../shared/run-events";
import type { AgentDefinition } from "./agent-definition";
import type { ProviderStatus, ReasoningEffort } from "../shared/provider";
import { codexDelegatingThreadConfig, type AppServerNotification, type AppServerRequest, type AppServerRequestHandler } from "./codex-app-server";
import type { McpToolImage } from "./mcp-types";
import type { SkillLibrary } from "./skill-library";
import { createIconToolRunner, iconToolDefinition, ICON_TOOL_NAME } from "./icon-tool";
import { blenderToolDefinition, parseBlenderToolInput } from "./blender-tool";
import { BLENDER_TOOL_NAME } from "../shared/blender";
import { REFERENCE_CLIP_TOOL_NAME } from "../shared/reference-clip";
import { parseReferenceClipToolInput, referenceClipToolDefinition } from "./reference-clip";
import { EXTERNAL_MCP_TOOL_NAME } from "../shared/mcp-servers";
import { externalMcpToolDefinition, parseExternalMcpToolInput } from "./external-mcp-tool";
import { OPEN_LINK_TOOL_NAME } from "../shared/user-links";
import { openLinkToolDefinition, parseOpenLinkToolInput } from "./user-links";
import { IMAGE_TOOL_NAME } from "../shared/image-generation";
import { imageToolDefinition, parseImageToolInput } from "./image-tool";
import {
  createSkillToolRunner, skillToolDefinition, SKILL_TOOL_NAME, STEERED_BATCH_CHARACTERS,
  type SkillDelivery, type SkillToolRunner,
} from "./skill-tool";
import {
  createStudioToolRunner, MalformedToolCallError, malformedCallsEndRun, MAX_CONSECUTIVE_MALFORMED_CALLS,
  parseStudioToolInput, studioToolDescription, studioToolInputSchema,
  STUDIO_TOOL_NAME,
} from "./studio-tools";
import { runTaskTool, taskToolDefinition, TASK_TOOL_NAME } from "./task-tool";
import { runQuestionTool, questionToolDefinition, QUESTION_TOOL_NAME } from "./question-tool";
import { buildConversationPrompt, buildFollowUpPrompt, continuesConversation } from "./conversation-prompt";
import type { ProviderSessionStore } from "./provider-sessions";
import { runDeveloperInstructions } from "./run-instructions";
import { createProseStream } from "./text-stream";
import { estimateTurnOutputTokens } from "./model-api/turn-contract";
import { DEFAULT_STALL_MS, describeStall, watchProgress, type ProgressWatchdog } from "./progress-watchdog";
import { codexLimitWarnings, LimitWarnings } from "./limit-warnings";

type JsonRecord = Record<string, unknown>;
const STEER_POLL_MS = 50;

function steerText(text: string): string {
  return `[Roqer relays a note the user typed while you were working. It is from the user, not from a tool:]\n${text}`;
}

/**
 * The turn input that puts notes in front of the model mid-turn: each note's
 * words, then every picture sent with them, as a message's own pictures
 * follow its prompt.
 */
export function noteInput(notes: readonly SteerNote[]) {
  return [
    ...notes.map((note) => ({ type: "text", text: noteText(note, steerText) })),
    ...notes.flatMap((note) => note.images.map((image) => ({ type: "image", url: `data:${image.mediaType};base64,${image.data}` }))),
  ];
}

export type ChatGptPlannerOptions = {
  appServer: ChatGptAppServer;
  cwd: string;
  model: string;
  /** What the model picker calls `model`, for the waiting line. Defaults to the provider's name. */
  modelName?: string;
  effort: ReasoningEffort;
  agent: AgentDefinition;
  skillLibrary: SkillLibrary;
  /** How long Codex may say nothing, outside a tool call, before the run is ended. Injectable for tests. */
  stallMs?: number;
  /** The chat this run belongs to, which names its kept thread. */
  chatId?: string;
  /** Where a chat's Codex thread waits for its next message. Without it, every run starts a new one. */
  sessions?: CodexThreadStore;
  /** Offer the `blender` tool: only while the user has turned the local Blender worker on. */
  blender?: boolean;
  /** Offer `reference_clip`: only in a chat holding a clip the user attached. */
  referenceClips?: boolean;
  /** Offer `external_mcp`: only while the user has at least one MCP server turned on. */
  externalMcp?: boolean;
  /** Offer `image`: only while the user has an image source set up and turned on. */
  imageGeneration?: boolean;
};

export interface ChatGptAppServer {
  getChatGptStatus(refreshToken?: boolean): Promise<ProviderStatus>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  subscribe(listener: (notification: AppServerNotification) => void): () => void;
  handleRequests(handler: AppServerRequestHandler): () => void;
  onDisconnect(listener: (error: Error) => void): () => void;
}

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function dynamicToolSpec() {
  return {
    type: "function",
    name: STUDIO_TOOL_NAME,
    description: studioToolDescription(),
    inputSchema: studioToolInputSchema(),
  };
}

function dynamicSkillSpec(library: SkillLibrary) {
  return { type: "function", ...skillToolDefinition(library) };
}

/**
 * The Roqer tools whose result is a plain string.
 *
 * They share one dispatch because they also share one failure rule: a bad
 * argument object is the model's to fix and comes back as a tool error, while
 * only a cancelled run ends the turn. Returning undefined means "not one of
 * mine", which is how the Studio tool keeps its own richer handling.
 */
function textToolRunner(
  tool: unknown,
  runSkillTool: (args: unknown) => Promise<string>,
  runIconTool: (args: unknown) => Promise<string>,
  context: PlannerContext,
): ((args: unknown) => Promise<string> | string) | undefined {
  if (tool === SKILL_TOOL_NAME) return runSkillTool;
  if (tool === ICON_TOOL_NAME) return runIconTool;
  if (tool === TASK_TOOL_NAME) return (args) => runTaskTool(context, args);
  if (tool === QUESTION_TOOL_NAME) return (args) => runQuestionTool(context, args);
  return undefined;
}

/**
 * Codex thread items that carry no action of Codex's own.
 *
 * Everything the model does to Studio or this machine has to go through
 * Roqer's dynamic tools, where the run engine classifies, approves, meters,
 * and cancels it. Codex's built-in shell, file edits, MCP servers, web search,
 * image viewing, and sub-agents all act on their own, with approvals off, so
 * the app-server is started with every one Codex can turn off disabled (see
 * `CODEX_LOCKDOWN_ARGS`). Codex 0.160 has no switch for its file-editing tool,
 * whose edits the read-only sandbox refuses instead. This list is the backstop
 * for a Codex version that offers one anyway: an item of any other type,
 * including one a later Codex adds, ends the turn.
 *
 * At the "ultra" effort the thread may delegate to sub-agents (see
 * `codexDelegatingThreadConfig`), and only then do their items pass.
 */
const CODEX_PASSIVE_ITEM_TYPES: ReadonlySet<string> = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "hookPrompt",
  "dynamicToolCall",
  "functionCallOutput",
  "contextCompaction",
  "enteredReviewMode",
  "exitedReviewMode",
  "sleep",
]);

/** Codex's items for starting, messaging and waiting on sub-agents. */
const CODEX_SUB_AGENT_ITEM_TYPES: ReadonlySet<string> = new Set(["collabAgentToolCall", "subAgentActivity"]);

/** The effort at which Codex delegates to sub-agents. */
export const CODEX_DELEGATING_EFFORT: ReasoningEffort = "ultra";

/**
 * A sub-agent named by a `subAgentActivity` item: its own thread, where it
 * sits under the run's main agent, and what happened to it. `started` is a
 * new one; `interacted` is one the thread already had, sent more work, as a
 * kept thread's next message can do. On a sub-agent's own thread the item
 * can name the main agent it reports to, which the caller leaves out.
 */
export function codexSubAgentActivity(notification: AppServerNotification): { threadId: string; path: string; kind: string } | null {
  if (notification.method !== "item/started") return null;
  const item = notification.params.item;
  if (!isRecord(item) || item.type !== "subAgentActivity") return null;
  if (typeof item.agentThreadId !== "string" || item.agentThreadId === "") return null;
  const path = typeof item.agentPath === "string" && item.agentPath !== "" ? item.agentPath : item.agentThreadId;
  return { threadId: item.agentThreadId, path, kind: typeof item.kind === "string" ? item.kind : "" };
}

const CODEX_ITEM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  commandExecution: "shell",
  fileChange: "file editing",
  mcpToolCall: "MCP servers",
  webSearch: "web search",
  imageView: "image viewer",
  imageGeneration: "image generation",
  collabAgentToolCall: "sub-agents",
  subAgentActivity: "sub-agents",
};

/**
 * The built-in Codex tool an item comes from, or null when the item is
 * passive. Web search is the one built-in tool the user can turn on for a
 * chat; its items pass only then.
 */
export function disallowedCodexItem(
  notification: AppServerNotification, allowed: { webSearch?: boolean; subAgents?: boolean } = {},
): string | null {
  if (notification.method !== "item/started") return null;
  const item = notification.params.item;
  if (!isRecord(item) || typeof item.type !== "string") return null;
  if (CODEX_PASSIVE_ITEM_TYPES.has(item.type)) return null;
  if (item.type === "webSearch" && allowed.webSearch === true) return null;
  if (CODEX_SUB_AGENT_ITEM_TYPES.has(item.type) && allowed.subAgents === true) return null;
  return CODEX_ITEM_DESCRIPTIONS[item.type] ?? `"${item.type}" tool`;
}

/** How long, after a run ends, a sub-agent turn that starts late is still stopped. */
const SUB_AGENT_LINGER_MS = 60_000;

/**
 * Stop what is still running under a run that has ended, and keep stopping
 * any sub-agent turn that starts for a while after: one already on its way
 * when the run ended, or one a stopping sub-agent started. The chat's next
 * message ends this at once: a kept thread's next run may send the same
 * sub-agents more work, and watches them itself.
 */
function stopLateSubAgents(appServer: ChatGptAppServer, mainThreadId: string, subAgents: Map<string, string | null>): void {
  const interrupt = (subThreadId: string, subTurnId: string) =>
    void appServer.request("turn/interrupt", { threadId: subThreadId, turnId: subTurnId }).catch(() => undefined);
  for (const [subThreadId, subTurnId] of subAgents) if (subTurnId !== null) interrupt(subThreadId, subTurnId);
  const known = new Set(subAgents.keys());
  let watching = true;
  const unsubscribe = appServer.subscribe((notification) => {
    if (!watching) return;
    const fromThread = notification.params.threadId;
    if (notification.method === "turn/started" && fromThread === mainThreadId) {
      stop();
      return;
    }
    if (typeof fromThread !== "string" || !known.has(fromThread)) return;
    const activity = codexSubAgentActivity(notification);
    if (activity !== null && activity.threadId !== mainThreadId) known.add(activity.threadId);
    const turn = notification.params.turn;
    if (notification.method === "turn/started" && isRecord(turn) && typeof turn.id === "string") interrupt(fromThread, turn.id);
  });
  const timer = setTimeout(() => stop(), SUB_AGENT_LINGER_MS);
  timer.unref?.();
  function stop() {
    watching = false;
    clearTimeout(timer);
    unsubscribe();
  }
}

/** The query of a web search Codex started, for the run's activity; null for any other notification. */
export function codexWebSearch(notification: AppServerNotification): string | null {
  if (notification.method !== "item/started") return null;
  const item = notification.params.item;
  if (!isRecord(item) || item.type !== "webSearch") return null;
  const query = typeof item.query === "string" && item.query.trim() !== "" ? item.query.trim() : "the web";
  return query.slice(0, 300);
}

/**
 * Whether Codex has just compacted the thread's context.
 *
 * Codex reports it two ways depending on its version: the older
 * `thread/compacted` notification and the `contextCompaction` thread item that
 * replaces it. Either means guidance delivered before it may now be a summary.
 */
function isCompaction(notification: AppServerNotification): boolean {
  if (notification.method === "thread/compacted") return true;
  if (notification.method !== "item/started" && notification.method !== "item/completed") return false;
  const item = notification.params.item;
  return isRecord(item) && item.type === "contextCompaction";
}

/**
 * How full the thread's context was at the latest model response, from
 * Codex's own token report: the `last` response's total, which is what it read
 * (cached included) plus what it wrote. The window is Codex's
 * `modelContextWindow` when it reports one, and null when it does not.
 */
export function codexContextUsage(notification: AppServerNotification): { usedTokens: number; windowTokens: number | null } | null {
  if (notification.method !== "thread/tokenUsage/updated") return null;
  const usage = notification.params.tokenUsage;
  if (!isRecord(usage) || !isRecord(usage.last)) return null;
  const used = usage.last.totalTokens;
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return null;
  const window = usage.modelContextWindow;
  const windowTokens = typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : null;
  return { usedTokens: used, windowTokens };
}

/** Codex's running token totals for one thread. `inputTokens` includes the cached part. */
export type CodexUsageTotals = Readonly<{ inputTokens: number; cachedInputTokens: number; outputTokens: number }>;

export const NO_CODEX_USAGE: CodexUsageTotals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

/**
 * The thread's running totals from Codex's token report: its `total`, which
 * covers every response on the thread so far, earlier runs' included. Null
 * when any of the three is missing or malformed, or the cached part is larger
 * than the input it is part of.
 */
export function codexUsageTotals(notification: AppServerNotification): CodexUsageTotals | null {
  if (notification.method !== "thread/tokenUsage/updated") return null;
  const usage = notification.params.tokenUsage;
  if (!isRecord(usage) || !isRecord(usage.total)) return null;
  const { inputTokens, cachedInputTokens, outputTokens } = usage.total;
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!count(inputTokens) || !count(cachedInputTokens) || !count(outputTokens) || cachedInputTokens > inputTokens) return null;
  return { inputTokens, cachedInputTokens, outputTokens };
}

/**
 * One run's usage: what the thread's totals grew by since `baseline`, the
 * totals the run started from. Null when any figure went down, which no
 * report from the same thread should do. Only input, cache reads and output
 * are counted: a cache-write figure, where Codex gives one, is not counted
 * apart, and Codex counts no requests and puts no price on the run.
 */
export function codexRunUsage(baseline: CodexUsageTotals, totals: CodexUsageTotals): RunUsage | null {
  const input = totals.inputTokens - baseline.inputTokens;
  const cached = totals.cachedInputTokens - baseline.cachedInputTokens;
  const output = totals.outputTokens - baseline.outputTokens;
  if (input < 0 || cached < 0 || output < 0 || cached > input) return null;
  return { inputTokens: input - cached, cacheReadTokens: cached, outputTokens: output };
}

/**
 * What a Codex notification says about how much the model has written.
 *
 * `characters` is streamed reply or reasoning text; Codex streams reasoning
 * only as the summary it chooses to show, so an estimate from it runs low.
 * `exact` is the output count Codex reports once a model response ends,
 * hidden reasoning included, and the next response counts from zero. A tool
 * call starting also ends the response it came from.
 */
export function codexStreamedOutput(notification: AppServerNotification): { characters?: number; exact?: number; ended?: true } | null {
  switch (notification.method) {
    case "item/agentMessage/delta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta": {
      const delta = notification.params.delta;
      return typeof delta === "string" && delta.length > 0 ? { characters: delta.length } : null;
    }
    case "thread/tokenUsage/updated": {
      const usage = notification.params.tokenUsage;
      const last = isRecord(usage) && isRecord(usage.last) ? usage.last : undefined;
      const exact = last?.outputTokens;
      return typeof exact === "number" && Number.isSafeInteger(exact) && exact >= 0 ? { exact } : null;
    }
    case "item/started": {
      const item = notification.params.item;
      return isRecord(item) && item.type === "dynamicToolCall" ? { ended: true } : null;
    }
    default:
      return null;
  }
}

/**
 * The turn input that hands a Roqer tool's images to the model.
 *
 * They cannot travel in the tool result. Codex's current models call dynamic
 * tools from JavaScript in Codex's own `exec` tool, and Codex gives that script
 * a dynamic tool's result as one string, in which an image is a line of base64
 * the model never sees. Turn input reaches the model the way an attached image
 * does, so the images follow the result there, labelled as tool output. They
 * are Roqer's own, never renderer text, and the user is not shown them as a note.
 */
function toolImageInput(operation: string, images: readonly McpToolImage[]) {
  const which = images.length === 1
    ? `the image ${operation} just returned`
    : `the ${images.length} images ${operation} just returned, in the order its result lists them`;
  return [
    { type: "text", text: `[Roqer attaches ${which}. This is tool output, not a message from the user.]` },
    ...images.map((image) => ({ type: "image", url: `data:${image.mediaType};base64,${image.data}` })),
  ];
}

/** What a tool result says in place of the images it does not carry. */
function toolImageNote(count: number, attached: boolean): string {
  if (count === 1) {
    return attached
      ? "[This result has an image. Roqer attaches it right after this result, in a message of its own.]"
      : "[This result had an image, but Roqer could not attach it, so you have not seen it. Do not describe or judge it.]";
  }
  return attached
    ? `[This result has ${count} images. Roqer attaches them right after this result, in a message of their own.]`
    : `[This result had ${count} images, but Roqer could not attach them, so you have not seen them. Do not describe or judge them.]`;
}

/**
 * The turn input that hands loaded skill guidance to the model.
 *
 * It cannot travel in the tool result either. The script a Codex model calls
 * tools from passes on at most 10,000 tokens of what they return, and one
 * call's guidance alone can be larger: a visual effect's two core references
 * are about 13,500 tokens. Past that Codex truncates it, and a run that loaded
 * those two together asked for the second again a minute later, only to be
 * told it already had it. Turn input has no such budget, and Codex accepting
 * it means the model will read it, which is what the "already loaded" pointer
 * on a repeat assumes.
 */
function skillGuidanceInput(delivery: SkillDelivery) {
  return [
    { type: "text", text: "[Roqer attaches the guidance load_skill just returned. This is tool output, not a message from the user.]" },
    { type: "text", text: delivery.text },
  ];
}

/**
 * What a `load_skill` result says in place of the guidance it does not carry.
 * What the call could not load is repeated here, so a script that reads only
 * the result still knows to ask again.
 */
function skillGuidanceNote(delivery: SkillDelivery): string {
  const note = `[Roqer attaches the ${delivery.name} guidance this call loaded (${delivery.delivered.join(", ")}) `
    + "right after this result, in a message of its own. Read it there before relying on it.]";
  if (delivery.notLoaded.length === 0) return note;
  return `${note}\n\nNot loaded in this call:\n${delivery.notLoaded.map((line) => `- ${line}`).join("\n")}`;
}

type DynamicToolSet = Readonly<{ blender: boolean; referenceClips: boolean; externalMcp: boolean; imageGeneration: boolean }>;

function dynamicToolSet(options: ChatGptPlannerOptions): DynamicToolSet {
  return {
    blender: options.blender === true, referenceClips: options.referenceClips === true,
    externalMcp: options.externalMcp === true, imageGeneration: options.imageGeneration === true,
  };
}

function parseDynamicCall(request: AppServerRequest, threadId: string, { blender, referenceClips, externalMcp, imageGeneration }: DynamicToolSet):
  { operation: string; args: JsonRecord } | null {
  if (request.method !== "item/tool/call" || request.params.threadId !== threadId) return null;
  if (request.params.tool === OPEN_LINK_TOOL_NAME) return parseOpenLinkToolInput(request.params.arguments);
  if (blender && request.params.tool === BLENDER_TOOL_NAME) return parseBlenderToolInput(request.params.arguments);
  if (imageGeneration && request.params.tool === IMAGE_TOOL_NAME) return parseImageToolInput(request.params.arguments);
  if (referenceClips && request.params.tool === REFERENCE_CLIP_TOOL_NAME) return parseReferenceClipToolInput(request.params.arguments);
  if (externalMcp && request.params.tool === EXTERNAL_MCP_TOOL_NAME) return parseExternalMcpToolInput(request.params.arguments);
  if (request.params.tool !== STUDIO_TOOL_NAME) return null;
  return parseStudioToolInput(request.params.arguments);
}

/**
 * A Codex thread kept for its chat's next message. Ephemeral threads live only
 * in the app-server process, so there is nothing to close here: forgetting the
 * id is enough, and a lost app-server takes every thread with it.
 */
export type CodexThread = {
  threadId: string;
  /** The settings the thread was started with. */
  key: string;
  /** The prompt of the last run that finished cleanly on this thread. */
  lastPrompt: string;
  /** Skill documents delivered into this thread and not compacted out of it since. */
  skills: SkillToolRunner;
  /** The thread's token totals as its last run left them, so the next run counts only its own. */
  usageTotals: CodexUsageTotals;
  close(): void;
};

export type CodexThreadStore = ProviderSessionStore<CodexThread>;

/**
 * Everything fixed when a thread starts. Model and effort are not in it: Codex
 * takes both per turn, so changing either keeps the conversation. Whether the
 * thread may delegate is, since sub-agents are a thread setting: moving to or
 * from "ultra" starts a new thread. The Studio
 * place is in it: a thread that read one place's scripts and parts would carry
 * them into a run against another.
 */
function threadKey(
  options: ChatGptPlannerOptions,
  { autoPlaytest, instanceId, webSearch, projectInstructions }: Pick<PlannerContext, "autoPlaytest" | "instanceId" | "webSearch" | "projectInstructions">,
): string {
  return JSON.stringify([
    instanceId, autoPlaytest, options.agent.id, options.agent.version, options.blender === true, options.referenceClips === true,
    options.externalMcp === true, webSearch === true, options.imageGeneration === true,
    // The project's instructions are fixed when the session starts, so an
    // edit starts a new one. None adds nothing, so a key from before they
    // existed still matches.
    ...(projectInstructions === undefined ? [] : [projectInstructions]),
    // Absent for every other effort, so a key from before it existed still matches.
    ...(options.effort === CODEX_DELEGATING_EFFORT ? ["delegates"] : []),
  ]);
}

async function startThread(options: ChatGptPlannerOptions, autoPlaytest: boolean, webSearch = false, projectInstructions?: string): Promise<string> {
  const delegates = options.effort === CODEX_DELEGATING_EFFORT;
  const started = await options.appServer.request("thread/start", {
    model: options.model,
    modelProvider: "openai",
    cwd: options.cwd,
    approvalPolicy: "never",
    sandbox: "read-only",
    environments: [],
    ephemeral: true,
    serviceName: "studio_workbench",
    baseInstructions: options.agent.systemInstructions,
    developerInstructions: runDeveloperInstructions(options.agent.developerInstructions, autoPlaytest, webSearch, projectInstructions),
    // The app server starts with web search disabled for every thread (see
    // CODEX_LOCKDOWN_ARGS); a chat the user turned it on for asks for it on
    // its own thread. A Codex that takes no per-thread override leaves the
    // model without search, and the run's activity then shows no searches.
    ...(delegates
      ? { config: codexDelegatingThreadConfig(webSearch) }
      : webSearch ? { config: { web_search: "live" } } : {}),
    dynamicTools: [
      dynamicToolSpec(),
      dynamicSkillSpec(options.skillLibrary),
      { type: "function", ...iconToolDefinition() },
      { type: "function", ...taskToolDefinition() },
      { type: "function", ...questionToolDefinition() },
      { type: "function", ...openLinkToolDefinition() },
      ...(options.blender === true ? [{ type: "function", ...blenderToolDefinition() }] : []),
      ...(options.imageGeneration === true ? [{ type: "function", ...imageToolDefinition() }] : []),
      ...(options.referenceClips === true ? [{ type: "function", ...referenceClipToolDefinition() }] : []),
      ...(options.externalMcp === true ? [{ type: "function", ...externalMcpToolDefinition() }] : []),
    ],
  });
  const thread = isRecord(started) && isRecord(started.thread) ? started.thread : null;
  const threadId = thread && typeof thread.id === "string" ? thread.id : null;
  if (!threadId) throw new Error("Codex did not start a ChatGPT conversation.");
  return threadId;
}

/**
 * A model-driven planner backed by the user's managed ChatGPT/Codex sign-in.
 *
 * Given a `sessions` store and a `chatId`, the thread is kept for the chat's
 * next message, which then carries only the new prompt.
 */
export function createChatGptPlanner(options: ChatGptPlannerOptions): Planner {
  return {
    id: "chatgpt-codex",
    // A note's pictures reach the model mid-turn as turn input, after its words.
    notePictures: true,
    async run(context: PlannerContext): Promise<string> {
      const checkCancelled = () => {
        if (context.signal.aborted) throw new Error("Run was cancelled.");
      };
      checkCancelled();
      context.progress("Connecting to ChatGPT", "Using your managed Codex sign-in");
      const account = await options.appServer.getChatGptStatus();
      if (account.kind !== "signed-in") throw new Error(account.message);
      checkCancelled();

      // A kept thread is used only when it has seen exactly this chat so far,
      // under the instructions this run asks for; anything else would put the
      // model in a conversation the user is not looking at.
      const chatId = options.sessions !== undefined ? options.chatId : undefined;
      const key = threadKey(options, context);
      const kept = chatId === undefined ? undefined : options.sessions!.take(chatId);
      const current = kept !== undefined && kept.key === key &&
        continuesConversation(context.conversation, kept.lastPrompt)
        ? kept
        : undefined;
      const resumed = current !== undefined;
      const threadId = current !== undefined ? current.threadId : await startThread(options, context.autoPlaytest, context.webSearch, context.projectInstructions);
      checkCancelled();

      const completion = deferred<{ status: string; summary: string }>();
      // Notifications and cancellation can reject before turn/start responds.
      void completion.promise.catch(() => undefined);
      const runStudioTool = createStudioToolRunner(context, { templates: options.skillLibrary });
      // A kept thread still holds what earlier messages loaded, so its cache
      // comes with it; a new thread starts from nothing. Guidance reaches the
      // model as turn input (see `skillGuidanceInput`), so it is batched by
      // that limit rather than by Claude Code's inline one.
      const runSkillTool = current !== undefined
        ? current.skills
        : createSkillToolRunner(options.skillLibrary, { maxBatchCharacters: STEERED_BATCH_CHARACTERS });
      const runIconTool = createIconToolRunner(options.skillLibrary);
      const prose = createProseStream((text) => context.say(text));
      let turnId: string | null = null;
      let streamedItemId: string | null = null;
      /** The thread's token totals when this run began, and as Codex last reported them. */
      const usageBaseline = current?.usageTotals ?? NO_CODEX_USAGE;
      let usageTotals = usageBaseline;
      /** What the model response in progress has streamed, for the waiting line's count. */
      let responseCharacters = 0;
      let settled = false;
      let failed = false;
      let disconnected = false;
      let interruptSent = false;
      let forwardingSteers = false;
      let steerTimer: ReturnType<typeof setInterval> | null = null;
      /** Malformed Studio or Blender calls since the last well-formed one. */
      let malformedCalls = 0;
      const delegates = options.effort === CODEX_DELEGATING_EFFORT;
      /**
       * The sub-agent threads started under this run, by the main agent or by
       * another sub-agent, with the turn each is running (null between turns).
       */
      const subAgents = new Map<string, string | null>();
      /**
       * Interrupting the main turn does not stop its sub-agents: they carry on,
       * and can start more, on the user's plan. Each running one is
       * interrupted on its own thread instead.
       */
      const stopSubAgents = () => {
        if (disconnected) return;
        for (const [subThreadId, subTurnId] of subAgents) {
          if (subTurnId === null) continue;
          subAgents.set(subThreadId, null);
          void options.appServer.request("turn/interrupt", { threadId: subThreadId, turnId: subTurnId }).catch(() => undefined);
        }
      };

      const finish = (status: string, summary: string) => {
        if (settled) return;
        settled = true;
        stopSubAgents();
        completion.resolve({ status, summary });
      };
      const interrupt = () => {
        if (!turnId || disconnected || interruptSent) return;
        interruptSent = true;
        void options.appServer.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
      };
      const fail = (error: unknown, interruptTurn = true) => {
        if (settled) return;
        settled = true;
        failed = true;
        if (interruptTurn) interrupt();
        stopSubAgents();
        completion.reject(error);
      };
      const stopDisconnect = options.appServer.onDisconnect((error) => {
        disconnected = true;
        fail(error, false);
      });

      const stallMs = options.stallMs ?? DEFAULT_STALL_MS;
      const watchdog: ProgressWatchdog = watchProgress(context.signal, stallMs);
      // Codex has no turn bound of Roqer's, so a model that goes quiet would
      // otherwise hold the run open, on the user's own allowance, until someone
      // pressed stop.
      const onStall = () => {
        if (!watchdog.stalled) return;
        const stall = describeStall(Math.round(stallMs / 1000), context.changes());
        context.status("Model stopped making progress", stall);
        fail(new Error(stall));
      };
      watchdog.signal.addEventListener("abort", onStall, { once: true });

      const forwardSteers = async () => {
        if (settled || forwardingSteers || turnId === null) return;
        const notes = takeNotes(context);
        if (notes.length === 0) return;
        forwardingSteers = true;
        try {
          await options.appServer.request("turn/steer", { threadId, expectedTurnId: turnId, input: noteInput(notes) });
          context.status(`Read your note${withPictures(notes)}`, notes.length === 1 ? notes[0].text : `${notes.length} notes reached the model.`);
        } catch (error) {
          fail(error instanceof Error ? error : new Error("ChatGPT could not receive your note."));
        } finally {
          forwardingSteers = false;
        }
      };

      const limitWarnings = new LimitWarnings("ChatGPT", (label, detail) => context.status(label, detail));
      const stopBuiltIn = (builtIn: string) => {
        const message = `ChatGPT tried to use Codex's built-in ${builtIn}, which Roqer does not allow: `
          + "every action has to go through Roqer's own tools and approvals. The run was stopped.";
        context.status("Stopped a built-in Codex tool", message);
        fail(new Error(message));
      };
      const noteSubAgent = (notification: AppServerNotification) => {
        const activity = codexSubAgentActivity(notification);
        if (activity === null || activity.threadId === threadId || subAgents.has(activity.threadId)) return;
        subAgents.set(activity.threadId, null);
        if (activity.kind !== "started") return;
        const name = activity.path.replace(/^\/root\/?/, "") || activity.path;
        context.status("Started a sub-agent", `${name}: it can reason and report back; Studio actions stay with the main agent.`);
      };
      /**
       * A sub-agent's thread, under the same rules as the main one: its work is
       * the run's progress, a built-in tool it reaches for ends the run, and
       * its own messages and turn endings are its report to the main agent,
       * not the run's reply or its end.
       */
      const watchSubAgent = (subThreadId: string, notification: AppServerNotification) => {
        if (notification.method === "turn/started") {
          const turn = notification.params.turn;
          subAgents.set(subThreadId, isRecord(turn) && typeof turn.id === "string" ? turn.id : null);
          if (settled) stopSubAgents();
          return;
        }
        if (notification.method === "turn/completed") {
          subAgents.set(subThreadId, null);
          return;
        }
        if (settled) return;
        watchdog.progressed();
        const searched = context.webSearch ? codexWebSearch(notification) : null;
        if (searched !== null) context.status("Searched the web", searched);
        const builtIn = disallowedCodexItem(notification, { webSearch: context.webSearch, subAgents: true });
        if (builtIn !== null) {
          stopBuiltIn(builtIn);
          return;
        }
        noteSubAgent(notification);
      };
      const stopNotifications = options.appServer.subscribe((notification: AppServerNotification) => {
        // Usage belongs to the account, not a thread, so it is not filtered by one.
        if (notification.method === "account/rateLimits/updated") {
          if (!settled) for (const warning of codexLimitWarnings(notification.params.rateLimits)) limitWarnings.warn(warning);
          return;
        }
        const fromThread = notification.params.threadId;
        if (fromThread !== threadId) {
          if (typeof fromThread === "string" && subAgents.has(fromThread)) watchSubAgent(fromThread, notification);
          return;
        }
        if (settled) return;
        // Every notification on this thread is progress, reasoning included.
        watchdog.progressed();
        const searched = context.webSearch ? codexWebSearch(notification) : null;
        if (searched !== null) context.status("Searched the web", searched);
        const builtIn = disallowedCodexItem(notification, { webSearch: context.webSearch, subAgents: delegates });
        if (builtIn !== null) {
          stopBuiltIn(builtIn);
          return;
        }
        if (delegates) noteSubAgent(notification);
        if (isCompaction(notification)) {
          runSkillTool.clearCache();
          return;
        }
        const output = codexStreamedOutput(notification);
        if (output?.characters !== undefined) {
          responseCharacters += output.characters;
          context.outputTokens(estimateTurnOutputTokens(responseCharacters), false);
        }
        if (output?.exact !== undefined) context.outputTokens(output.exact, true);
        if (output?.exact !== undefined || output?.ended) responseCharacters = 0;
        const contextReading = codexContextUsage(notification);
        if (contextReading !== null) context.contextUsage(contextReading.usedTokens, contextReading.windowTokens);
        const totals = codexUsageTotals(notification);
        const usage = totals === null ? null : codexRunUsage(usageBaseline, totals);
        if (totals !== null && usage !== null) {
          usageTotals = totals;
          context.runUsage(usage);
        }
        if (notification.method === "item/agentMessage/delta") {
          const delta = notification.params.delta;
          if (typeof delta !== "string" || delta === "") return;
          // Codex emits one item per agent message, and a turn that calls tools
          // produces several. Each is its own document, so the boundary between
          // two of them is a paragraph break, not a bare concatenation.
          const itemId = typeof notification.params.itemId === "string" ? notification.params.itemId : null;
          if (itemId !== streamedItemId) {
            streamedItemId = itemId;
            prose.beginSegment();
          }
          prose.push(delta);
          return;
        }
        if (notification.method === "item/completed") {
          // Only the fallback for a turn that streamed no deltas at all.
          const item = notification.params.item;
          if (streamedItemId === null && isRecord(item) && item.type === "agentMessage" && typeof item.text === "string") {
            prose.beginSegment();
            prose.push(item.text);
          }
          return;
        }
        if (notification.method === "turn/completed") {
          const turnValue = notification.params.turn;
          const status = isRecord(turnValue) && typeof turnValue.status === "string"
            ? turnValue.status
            : "failed";
          const error = isRecord(turnValue) && isRecord(turnValue.error) && typeof turnValue.error.message === "string"
            ? turnValue.error.message
            : undefined;
          if (status === "failed") fail(new Error(error ?? "ChatGPT turn failed."), false);
          else finish(status, prose.text().trim() || `ChatGPT turn ${status}.`);
          return;
        }
        if (notification.method === "error") {
          if (notification.params.willRetry === true) return;
          const error = notification.params.error;
          if (isRecord(error) && typeof error.message === "string") fail(new Error(error.message));
        }
      });

      const handleRequest = async (request: AppServerRequest): Promise<unknown> => {
        if (settled || context.signal.aborted) return undefined;
        if (request.method === "item/tool/call" && request.params.threadId === threadId) {
          const callTurnId = request.params.turnId;
          const runTextTool = textToolRunner(request.params.tool, (args) => deliverSkill(args, callTurnId), runIconTool, context);
          if (runTextTool) {
            try {
              return {
                success: true,
                contentItems: [{ type: "inputText", text: await runTextTool(request.params.arguments) }],
              };
            } catch (error) {
              if (context.signal.aborted) {
                fail(error);
              }
              return {
                success: false,
                contentItems: [{ type: "inputText", text: error instanceof Error ? error.message : String(error) }],
              };
            }
          }
        }
        let call: ReturnType<typeof parseDynamicCall>;
        try {
          call = parseDynamicCall(request, threadId, dynamicToolSet(options));
        } catch (error) {
          if (!(error instanceof MalformedToolCallError)) {
            fail(error);
            throw error;
          }
          // The model's mistake to correct, answered like any failed call;
          // only a run of them that is not converging ends the run.
          if (++malformedCalls >= MAX_CONSECUTIVE_MALFORMED_CALLS) fail(malformedCallsEndRun(error.message));
          return { success: false, contentItems: [{ type: "inputText", text: error.message }] };
        }
        if (!call) return undefined;
        malformedCalls = 0;

        let result: Awaited<ReturnType<typeof runStudioTool>>;
        try {
          result = await runStudioTool(call.operation, call.args);
        } catch (error) {
          fail(error);
          throw error;
        }
        const images = result.images ?? [];
        if (images.length === 0) return { success: result.ok, contentItems: [{ type: "inputText", text: result.text }] };
        // Accepted before the result is returned, so the images are already
        // waiting when the model next reads, rather than racing it there.
        const attached = await attachToolImages(call.operation, images, request.params.turnId);
        return {
          success: result.ok,
          contentItems: [{ type: "inputText", text: `${result.text}\n\n${toolImageNote(images.length, attached)}` }],
        };
      };

      /**
       * Loads guidance and hands it to the model as turn input; see
       * `skillGuidanceInput`. A call that delivered nothing new, only pointers
       * to earlier guidance or reasons something did not load, stays in the
       * result, which is short. Guidance Codex would not take is forgotten, so
       * asking again sends it in full rather than as a pointer to nothing.
       */
      const deliverSkill = async (args: unknown, callTurnId: unknown): Promise<string> => {
        const delivery = await runSkillTool.deliver(args);
        if (delivery.delivered.length === 0) return delivery.text;
        const expectedTurnId = typeof callTurnId === "string" ? callTurnId : turnId;
        if (!settled && !disconnected && expectedTurnId !== null) {
          try {
            await options.appServer.request("turn/steer", { threadId, expectedTurnId, input: skillGuidanceInput(delivery) });
            return skillGuidanceNote(delivery);
          } catch {
            // Refused, most likely because the turn ended meanwhile; answered below.
          }
        }
        runSkillTool.forget(delivery.name, delivery.delivered);
        const resources = delivery.delivered.join(", ");
        if (!settled) {
          context.status("Guidance not shown to ChatGPT", `Codex would not take the ${delivery.name} guidance (${resources}), so ChatGPT was told it has not read it.`);
        }
        throw new Error(`Roqer could not hand you the ${delivery.name} guidance (${resources}), so you have not read it. Load it again before relying on it.`);
      };

      /** Hands a tool's images to the model as turn input; see `toolImageInput`. */
      const attachToolImages = async (operation: string, images: readonly McpToolImage[], callTurnId: unknown): Promise<boolean> => {
        const expectedTurnId = typeof callTurnId === "string" ? callTurnId : turnId;
        if (settled || disconnected || expectedTurnId === null) return false;
        try {
          await options.appServer.request("turn/steer", { threadId, expectedTurnId, input: toolImageInput(operation, images) });
          return true;
        } catch {
          // A run that ended meanwhile refused it; there is nobody to tell.
          if (!settled) {
            const what = images.length === 1 ? ["an image", "it"] : [`${images.length} images`, "them"];
            context.status("Images not shown to ChatGPT", `Codex would not take ${what[0]} from ${operation}, so ChatGPT was told it has not seen ${what[1]}.`);
          }
          return false;
        }
      };

      // A tool call is Roqer's time, not the model's: an approval or a question
      // can wait on the user indefinitely without anything being stuck.
      const stopRequests = options.appServer.handleRequests(async (request) => {
        if (request.params.threadId !== threadId) return handleRequest(request);
        const release = watchdog.hold();
        try {
          return await handleRequest(request);
        } finally {
          release();
        }
      });

      const onAbort = () => {
        fail(new Error("Run was cancelled."));
      };
      context.signal.addEventListener("abort", onAbort, { once: true });

      try {
        if (settled) await completion.promise;
        checkCancelled();
        context.progress(`Thinking with ${options.modelName ?? "ChatGPT"}`);
        const turnStarted = options.appServer.request("turn/start", {
          threadId,
          input: [
            {
              type: "text",
              text: resumed
                ? buildFollowUpPrompt(context.conversation, context.prompt, (name) => runSkillTool.isLoaded(name))
                : buildConversationPrompt(context.conversation, context.prompt),
            },
            ...context.images.map((image) => ({
              type: "image",
              url: `data:${image.mediaType};base64,${image.data}`,
            })),
          ],
          model: options.model,
          effort: options.effort,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          cwd: options.cwd,
        }).then((turnResult) => {
          const turn = isRecord(turnResult) && isRecord(turnResult.turn) ? turnResult.turn : null;
          turnId = turn && typeof turn.id === "string" ? turn.id : null;
          if (!turnId) throw new Error("Codex did not start the ChatGPT turn.");
          // Cancellation may win before the server acknowledges the new turn.
          if (failed) interrupt();
        });
        await Promise.race([turnStarted, completion.promise.then(() => turnStarted)]);
        steerTimer = setInterval(() => void forwardSteers(), STEER_POLL_MS);
        void forwardSteers();
        if (context.signal.aborted) {
          interrupt();
          throw new Error("Run was cancelled.");
        }

        const completed = await completion.promise;
        if (completed.status === "interrupted") throw new Error("Run was cancelled.");
        // Only a turn that finished cleanly leaves the thread describing what
        // the chat now shows; any other ending simply forgets it.
        if (chatId !== undefined && completed.status === "completed") {
          options.sessions!.put(chatId, {
            threadId, key, lastPrompt: context.prompt, skills: runSkillTool, usageTotals, close: () => undefined,
          });
        }
        return completed.summary;
      } finally {
        if (steerTimer !== null) clearInterval(steerTimer);
        context.signal.removeEventListener("abort", onAbort);
        watchdog.signal.removeEventListener("abort", onStall);
        watchdog.stop();
        stopRequests();
        stopNotifications();
        stopDisconnect();
        if (subAgents.size > 0 && !disconnected) stopLateSubAgents(options.appServer, threadId, subAgents);
      }
    },
  };
}
