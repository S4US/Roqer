import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import type { Planner, PlannerContext, SteerNote } from "./run-engine";
import {
  MAX_RECORDED_REQUESTS, MAX_REQUEST_TOOL_CHARS, MAX_REQUEST_TOOLS, type RunRequestUsage, type RunUsage,
} from "../shared/run-events";
import { isGatewayOperation } from "../shared/gateway-operations";
import { isKnownTool } from "../shared/mcp-tools";
import type { AgentDefinition } from "./agent-definition";
import type { ProviderStatus, ReasoningEffort } from "../shared/provider";
import { CLAUDE_ULTRACODE_EFFORT, type ClaudeLauncher } from "./claude-cli";
import type { SkillLibrary } from "./skill-library";
import { createSkillToolRunner, SKILL_TOOL_NAME, type SkillToolRunner } from "./skill-tool";
import { STUDIO_TOOL_NAME } from "./studio-tools";
import { createWorkbenchToolInvoker, workbenchMcpTools, workbenchToolNames } from "./workbench-tools";
import { buildConversationPrompt, buildFollowUpPrompt, buildResumePrompt, continuesConversation } from "./conversation-prompt";
import type { ClaudeSessionRegistry } from "./claude-session-registry";
import type { ProviderSessionStore } from "./provider-sessions";
import { runDeveloperInstructions } from "./run-instructions";
import { createProseStream } from "./text-stream";
import { estimateTurnOutputTokens } from "./model-api/turn-contract";
import { DEFAULT_STALL_MS, describeStall, watchProgress } from "./progress-watchdog";
import { claudeLimitWarning, LimitWarnings } from "./limit-warnings";
import {
  startWorkbenchMcpServer, type WorkbenchMcpServerHandle, type WorkbenchMcpToolResult,
} from "./workbench-mcp-server";

type JsonRecord = Record<string, unknown>;

function steerText(text: string): string {
  return `[Roqer relays a note the user typed while you were working. It is from the user, not from a tool:]\n${text}`;
}

/**
 * Notes are written to Claude Code as soon as they are queued, and it shows
 * them to the model at its next step, so the explanation behind a "none of
 * these" answer normally arrives with this result. If it has not, ending the
 * turn makes Claude Code start the next one with it.
 */
const ESCAPE_RESULT =
  "The user chose none of the offered options and explained why in a note. Do not act on any of the offered options. The note reaches you as a user message with this result; follow it. If you do not see it, end this turn without further actions and it will arrive as the next message.";

/** How often queued notes are handed to Claude Code while a turn runs. */
const NOTE_POLL_MS = 400;

/**
 * How long, after a turn ends with notes the model has not read, to wait for
 * the turn Claude Code starts for them. It starts that turn by itself, usually
 * within a few seconds; this is only the limit for a process that never does.
 */
const NOTE_TURN_TIMEOUT_MS = 60_000;

/** The MCP server name Claude Code namespaces the tool under. */
const MCP_SERVER_NAME = "workbench";

/**
 * Every tool Roqer grants a Claude run, as Claude Code names them, in the
 * order they are announced: Blender only while the user has it on,
 * reference_clip only in a chat with clips.
 */
function qualifiedToolNames(options: ClaudePlannerOptions): string[] {
  return workbenchToolNames(options).map((name) => `mcp__${MCP_SERVER_NAME}__${name}`);
}

export type ClaudePlannerOptions = {
  launcher: ClaudeLauncher;
  getStatus(): Promise<ProviderStatus>;
  cwd: string;
  model: string;
  /** What the model picker calls `model`, for the waiting line. Defaults to the provider's name. */
  modelName?: string;
  effort: ReasoningEffort;
  /** Whether Claude Code listed `model` as taking `--effort`; passing it otherwise is an error. */
  supportsEffort: boolean;
  agent: AgentDefinition;
  skillLibrary: SkillLibrary;
  /** How long Claude may say nothing, outside a tool call, before the run is ended. Injectable for tests. */
  stallMs?: number;
  /** How often queued notes are handed over mid-turn, and how long a run waits for the turn that reads them. For tests. */
  notePollMs?: number;
  noteTurnTimeoutMs?: number;
  /** The chat this run belongs to, which names its kept session. */
  chatId?: string;
  /** Where a chat's Claude Code process waits for its next message. Without it, every run starts a new one. */
  sessions?: ClaudeSessionStore;
  /** Offer the `blender` tool: only while the user has turned the local Blender worker on. */
  blender?: boolean;
  /** Offer `reference_clip`: only in a chat holding a clip the user attached. */
  referenceClips?: boolean;
  /** Offer `external_mcp`: only while the user has at least one MCP server turned on. */
  externalMcp?: boolean;
  /** Offer `image`: only while the user has an image source set up and turned on. */
  imageGeneration?: boolean;
  /** Where each chat's saved Claude Code session is recorded. Without it, sessions are not saved. */
  registry?: ClaudeSessionRegistry;
  /**
   * Ask Claude Code for summaries of the model's reasoning
   * (`--thinking-display summarized`), shown under "Show reasoning" while it
   * works. Only for a Claude Code known to take the flag; see
   * `claudeTakesThinkingDisplay`.
   */
  thinkingSummaries?: boolean;
  /**
   * Told when this Claude Code refused `--thinking-display`. The run is then
   * tried once more without it, and the caller can stop asking for it.
   */
  onThinkingDisplayRefused?: () => void;
};

/**
 * Whether a run failed because Claude Code refused `--thinking-display`. The
 * flag is hidden from its help, so a later release may drop or rename it, and
 * Claude Code then exits before the run starts, naming the option it does not
 * take.
 */
export function refusedThinkingDisplay(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /thinking-display/i.test(text) && /unknown|unrecogni[sz]ed|invalid|not (?:a )?valid|not allowed|unexpected/i.test(text);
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

/**
 * How long Claude Code waits on one call to Roqer's tools before giving up on
 * it, in milliseconds.
 *
 * Claude Code's default for an HTTP server is 60 s, a hard wall-clock limit.
 * Past it the model is told the call timed out while Roqer carries on, so a
 * capture that finished at 65 s never reached the model, and a playtest start
 * Roqer would have waited 90 s for was abandoned at 60. Approvals and
 * questions wait on the user for as long as the user takes. Roqer bounds every
 * call itself (`timeoutForTool`), and cancelling a run ends the Claude Code
 * process, so this limit only has to stay out of the way. Claude Code also
 * moves an MCP call still running after two minutes to the background when
 * the user's environment asks for that; `claudeChildEnvironment` turns it off.
 */
export const CLAUDE_TOOL_CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/**
 * Write the MCP endpoint and its bearer token to a private file.
 *
 * `--mcp-config` also takes the JSON inline, but a command line is readable by
 * any process on the machine, and the token is what authorises Studio access.
 */
async function writeMcpConfig(directory: string, server: WorkbenchMcpServerHandle): Promise<string> {
  const configuration = {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: "http",
        url: server.url,
        headers: { Authorization: `Bearer ${server.token}` },
        timeout: CLAUDE_TOOL_CALL_TIMEOUT_MS,
      },
    },
  };
  const file = path.join(directory, "mcp.json");
  await fs.writeFile(file, JSON.stringify(configuration), { encoding: "utf8", mode: 0o600 });
  return file;
}

function systemPrompt(options: ClaudePlannerOptions, autoPlaytest: boolean, webSearch = false, projectInstructions?: string): string {
  return [
    options.agent.systemInstructions,
    "<developer-instructions>",
    runDeveloperInstructions(options.agent.developerInstructions, autoPlaytest, webSearch, projectInstructions),
    "</developer-instructions>",
  ].join("\n\n");
}

/**
 * Claude Code's own web tools, the only built-in tools a run may have, and
 * only when the user turned web search on: a search, and reading a page a
 * search found. Both are shown in the run's activity as they happen.
 */
export const CLAUDE_WEB_TOOLS: readonly string[] = ["WebSearch", "WebFetch"];

/**
 * Claude Code's tool for dynamic workflows, given to a run at ultracode only.
 * A workflow's script has no Node APIs, and its sub-agents get the run's own
 * tool list: Roqer's tools, reached through Roqer's MCP server and its
 * approvals, and nothing of Claude Code's own.
 */
export const CLAUDE_WORKFLOW_TOOL = "Workflow";

/** Whether a run starts Claude Code with ultracode: the "ultra" effort, on a model that takes `--effort`. */
export function claudeUltracode(options: Pick<ClaudePlannerOptions, "effort" | "supportsEffort">): boolean {
  return options.supportsEffort && options.effort === CLAUDE_ULTRACODE_EFFORT;
}

/** The searches and page reads in one of the main agent's messages, for the run's activity. */
export function webToolUses(message: JsonRecord): Array<{ label: string; detail: string }> {
  if (message.parent_tool_use_id != null) return [];
  const payload = message.message;
  if (!isRecord(payload) || !Array.isArray(payload.content)) return [];
  const uses: Array<{ label: string; detail: string }> = [];
  for (const block of payload.content) {
    if (!isRecord(block) || block.type !== "tool_use" || !isRecord(block.input)) continue;
    if (block.name === "WebSearch" && typeof block.input.query === "string") {
      uses.push({ label: "Searched the web", detail: block.input.query.slice(0, 300) });
    } else if (block.name === "WebFetch" && typeof block.input.url === "string") {
      uses.push({ label: "Read a web page", detail: block.input.url.slice(0, 300) });
    }
  }
  return uses;
}

/**
 * The saved Claude Code session a process continues, or starts under a fixed
 * id so that the next process can resume it.
 *
 * `usage` is what the saved conversation had already spent, for a resumed
 * session whose totals were recorded. Absent or null, the process cannot tell
 * the conversation's totals from its own until its first result says what
 * they are.
 */
export type SessionRef = { id: string; resume: boolean; usage?: ClaudeUsageTotals | null };

/**
 * Write the system prompt beside the MCP config rather than onto the command
 * line.
 *
 * On Windows a command line is capped at 32,767 characters, which a prompt
 * allowed 64 KB per instruction file would eventually overrun, failing the
 * launch outright.
 */
async function writeSystemPrompt(directory: string, text: string): Promise<string> {
  const file = path.join(directory, "system-prompt.md");
  await fs.writeFile(file, text, { encoding: "utf8", mode: 0o600 });
  return file;
}

function buildArguments(
  options: ClaudePlannerOptions, configPath: string, systemPromptPath: string, ref: SessionRef | null = null, slashCommands = false,
  webSearch = false,
): string[] {
  // Roqer's compaction process only runs `/compact`, so it never needs workflows.
  const ultracode = claudeUltracode(options) && !slashCommands;
  const ownTools = [...(webSearch ? CLAUDE_WEB_TOOLS : []), ...(ultracode ? [CLAUDE_WORKFLOW_TOOL] : [])];
  const args = [
    "--print",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    // Claude Code echoes each user message at the moment the model is given
    // it, which is how a run knows its notes were read.
    "--replay-user-messages",
    // A saved session survives the process: a failed or cancelled run, an
    // idle close, a changed model, or a restart resumes it rather than
    // starting the chat over from a bounded replay.
    ...(ref === null ? ["--no-session-persistence"] : ref.resume ? ["--resume", ref.id] : ["--session-id", ref.id]),
    "--model", options.model,
    "--system-prompt-file", systemPromptPath,
    // Roqer owns every Studio action, so Claude Code keeps none of its own
    // tools: no shell, filesystem, subagents, or ambient native skills. The
    // exceptions are its web search and page reading, when the user turned
    // web search on for the chat, and its workflows at ultracode.
    "--tools", ownTools.join(","),
    // Only Roqer's own compaction process takes a slash command; a run's
    // prompt is the user's text and is never read as one.
    ...(slashCommands ? [] : ["--disable-slash-commands"]),
    "--setting-sources", "",
    "--strict-mcp-config",
    "--mcp-config", configPath,
    "--allowedTools", [...qualifiedToolNames(options), ...ownTools].join(","),
  ];
  // Ultracode is not a level of `--effort`: it runs at Max with the setting on.
  if (options.supportsEffort) args.push("--effort", options.effort === CLAUDE_ULTRACODE_EFFORT ? "max" : options.effort);
  // Workflows are turned on here because Roqer starts Claude Code without the
  // user's own settings; an administrator's managed settings still win.
  if (ultracode) args.push("--settings", JSON.stringify({ ultracode: true, enableWorkflows: true }));
  // Without it a model that hides its reasoning streams empty thinking blocks;
  // summarized, it streams a readable account of what it is working out.
  if (options.thinkingSummaries === true) args.push("--thinking-display", "summarized");
  return args;
}

/**
 * What a `stream_event` from the main agent's own reply means for the prose.
 *
 * `start` is every point where Claude Code opens a new message or a new text
 * block. Deltas either side of one of those are separate documents, so the
 * assembler has to be told about the seam rather than concatenating across it.
 */
function streamedProse(message: JsonRecord): { start: boolean; text: string } | null {
  if (message.parent_tool_use_id != null) return null;
  const event = message.event;
  if (!isRecord(event)) return null;

  if (event.type === "message_start") return { start: true, text: "" };
  if (event.type === "content_block_start") {
    const block = event.content_block;
    return isRecord(block) && block.type === "text" ? { start: true, text: "" } : null;
  }
  if (event.type !== "content_block_delta") return null;

  const delta = event.delta;
  if (!isRecord(delta) || delta.type !== "text_delta" || typeof delta.text !== "string") return null;
  return { start: false, text: delta.text };
}

/**
 * What a `stream_event` from the main agent says about how much it has written.
 *
 * `start` opens a new API response, whose count begins again at zero.
 * `characters` is what one delta streamed: reply text, thinking Claude Code
 * passes through, or a tool call's arguments. `exact` is the output count the
 * API reports as a response ends, which includes thinking that was never shown.
 */
export function streamedOutput(message: JsonRecord): { start?: true; characters?: number; exact?: number } | null {
  if (message.parent_tool_use_id != null) return null;
  const event = message.event;
  if (!isRecord(event)) return null;

  if (event.type === "message_start") return { start: true };
  if (event.type === "message_delta") {
    const usage = event.usage;
    const exact = isRecord(usage) ? usage.output_tokens : undefined;
    return typeof exact === "number" && Number.isSafeInteger(exact) && exact >= 0 ? { exact } : null;
  }
  if (event.type !== "content_block_delta" || !isRecord(event.delta)) return null;
  const delta = event.delta;
  const streamed = delta.type === "text_delta" ? delta.text
    : delta.type === "thinking_delta" ? delta.thinking
      : delta.type === "input_json_delta" ? delta.partial_json
        : undefined;
  return typeof streamed === "string" && streamed.length > 0 ? { characters: streamed.length } : null;
}

/**
 * The main agent's reasoning text in one `stream_event`, or null. A new
 * thinking block opens with a paragraph break, so the summaries Claude Code
 * streams block by block read as separate paragraphs.
 */
export function streamedReasoning(message: JsonRecord): string | null {
  if (message.type !== "stream_event" || message.parent_tool_use_id != null) return null;
  const event = message.event;
  if (!isRecord(event)) return null;
  if (event.type === "content_block_start") {
    return isRecord(event.content_block) && event.content_block.type === "thinking" ? "\n\n" : null;
  }
  if (event.type !== "content_block_delta" || !isRecord(event.delta)) return null;
  const delta = event.delta;
  return delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking !== ""
    ? delta.thinking
    : null;
}

/**
 * The thinking tokens a finished main-agent response used, from the usage on
 * its `message_delta`, or null for any other message. Unlike the live
 * reports, this is the API's own count, including thinking never shown.
 */
export function responseThinkingTotal(message: JsonRecord): number | null {
  if (message.type !== "stream_event" || message.parent_tool_use_id != null) return null;
  const event = message.event;
  if (!isRecord(event) || event.type !== "message_delta" || !isRecord(event.usage)) return null;
  const details = event.usage.output_tokens_details;
  const tokens = isRecord(details) ? details.thinking_tokens : undefined;
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null;
}

/**
 * How many tokens the main agent just thought, from Claude Code's
 * `system/thinking_tokens` report, or null for any other message.
 *
 * A model that keeps its thinking hidden streams empty thinking deltas, so
 * this report is the only sign it is working. One response can think for many
 * minutes (up to the whole output limit) before its first word or tool call.
 */
export function thinkingTokensDelta(message: JsonRecord): number | null {
  if (message.type !== "system" || message.subtype !== "thinking_tokens") return null;
  if (message.parent_tool_use_id != null) return null;
  const delta = message.estimated_tokens_delta;
  return typeof delta === "number" && Number.isSafeInteger(delta) && delta > 0 ? delta : null;
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * How full the conversation's context was at one of the main agent's
 * responses, from the usage on its `assistant` message: everything the request
 * read, cached or not, plus what it wrote. A subagent works in a context of its
 * own, so its messages say nothing about the conversation's.
 */
export function claudeContextUsage(message: JsonRecord): { usedTokens: number; model: string | null } | null {
  if (message.type !== "assistant" || message.parent_tool_use_id != null) return null;
  const payload = message.message;
  if (!isRecord(payload) || !isRecord(payload.usage)) return null;
  const usage = payload.usage;
  const input = tokenCount(usage.input_tokens);
  if (input === undefined) return null;
  const usedTokens = input +
    (tokenCount(usage.cache_creation_input_tokens) ?? 0) +
    (tokenCount(usage.cache_read_input_tokens) ?? 0) +
    (tokenCount(usage.output_tokens) ?? 0);
  return Number.isSafeInteger(usedTokens)
    ? { usedTokens, model: typeof payload.model === "string" ? payload.model : null }
    : null;
}

/**
 * The context window Claude Code reports for the main agent's model in a
 * turn's `result`, under `modelUsage`. That map is keyed by the model Claude
 * Code asked for, which may carry a bracketed variant such as `[1m]` that the
 * API's own name for the model does not, so a key matches either way. Null
 * when no key matches: the window of some other model (a subagent's) is not
 * the conversation's.
 */
export function claudeContextWindow(result: JsonRecord, models: readonly (string | null)[]): number | null {
  if (!isRecord(result.modelUsage)) return null;
  const bare = (model: string) => model.replace(/\[[^\]]*\]$/, "");
  const wanted = models.filter((model): model is string => model !== null);
  for (const [key, entry] of Object.entries(result.modelUsage)) {
    if (!wanted.some((model) => model === key || bare(model) === bare(key))) continue;
    const window = isRecord(entry) ? tokenCount(entry.contextWindow) : undefined;
    if (window !== undefined && window > 0) return window;
  }
  return null;
}

/**
 * Claude Code's running totals for its whole process, summed over every model
 * it called: the main agent, Task subagents, and its own compaction.
 */
export type ClaudeUsageTotals = {
  /** Input not read from or written to the prompt cache. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
};

/**
 * What a turn's `result` says about the process's usage.
 *
 * Claude Code documents its `result` fields this way (checked against 2.1.287):
 * `modelUsage` and `total_cost_usd` are running totals across every turn of a
 * streaming-input session, so the latest result is read rather than results
 * summed, and an error result may carry them zeroed. `usage` covers only the
 * main agent's loop, so it is not used. `num_turns` is the turn's own count of
 * the main agent's requests, which does add up across turns.
 *
 * A malformed figure is left out rather than failing the run; a total is
 * absent unless every model's entry gave a well-formed count for it. Null for
 * anything but a top-level `result`.
 */
export function claudeResultUsage(message: JsonRecord): { totals: Partial<ClaudeUsageTotals>; requests?: number } | null {
  if (message.type !== "result" || message.parent_tool_use_id != null) return null;
  const totals: Partial<ClaudeUsageTotals> = {};
  const models = message.modelUsage;
  const entries = isRecord(models) ? Object.values(models) : [];
  // A result that named no model said nothing about tokens. Summing no models
  // would read as zero, which a conversation measuring itself from nothing
  // would take for the truth.
  if (entries.length > 0) {
    const sum = (field: string): number | undefined => {
      let total = 0;
      for (const entry of entries) {
        const count = isRecord(entry) ? tokenCount(entry[field]) : undefined;
        if (count === undefined) return undefined;
        total += count;
      }
      return Number.isSafeInteger(total) ? total : undefined;
    };
    const fields = [
      ["inputTokens", "inputTokens"], ["cacheReadTokens", "cacheReadInputTokens"],
      ["cacheWriteTokens", "cacheCreationInputTokens"], ["outputTokens", "outputTokens"],
    ] as const;
    for (const [name, field] of fields) {
      const total = sum(field);
      if (total !== undefined) totals[name] = total;
    }
  }
  const cost = message.total_cost_usd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) totals.costUsd = cost;
  const requests = tokenCount(message.num_turns);
  return requests === undefined ? { totals } : { totals, requests };
}

/**
 * The totals a result gave, when it gave every one of them.
 *
 * A partial reading cannot stand in for a conversation's totals: a missing
 * figure read as nothing would make the next run's share of it look larger
 * than it was.
 */
export function completeUsageTotals(reading: Partial<ClaudeUsageTotals> | undefined): ClaudeUsageTotals | null {
  if (reading === undefined) return null;
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, costUsd } = reading;
  if (inputTokens === undefined || cacheReadTokens === undefined || cacheWriteTokens === undefined ||
    outputTokens === undefined || costUsd === undefined) return null;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, costUsd };
}

/**
 * One run's share of a Claude Code conversation's running totals.
 *
 * A kept or resumed process carries the totals of every earlier run in the
 * chat, so the run reports what they grew by since it began. A figure that
 * went down is a zeroed error result, not a refund, and is ignored. Nothing is
 * reported until a result has given both the input and the output totals.
 */
export class ClaudeRunUsage {
  private baseline: ClaudeUsageTotals | null;
  private readonly seen = new Set<keyof ClaudeUsageTotals>();
  private requests: number | undefined;

  /**
   * `totals` is the conversation's own record, advanced in place for the next
   * run. `baselineKnown` is false when they are not what Claude Code will
   * report, in which case the first result sets them and this run reports
   * nothing rather than the whole conversation's figures.
   */
  constructor(private readonly totals: ClaudeUsageTotals, baselineKnown = true) {
    this.baseline = baselineKnown ? { ...totals } : null;
  }

  /**
   * Whether a result has said what the conversation's totals are, so they are
   * worth saving for the next process to measure itself against. False until
   * one has: a turn that ended without them leaves the totals as they were,
   * and a zero saved over a conversation that spent more would be charged to
   * whatever resumed it.
   */
  get totalsRecorded(): boolean {
    return this.baseline !== null && this.seen.has("inputTokens") && this.seen.has("outputTokens");
  }

  /** Fold in one message; the run's usage so far when it was a result that said enough, else null. */
  observe(message: JsonRecord): RunUsage | null {
    const reading = claudeResultUsage(message);
    if (reading === null) return null;
    for (const [name, value] of Object.entries(reading.totals) as Array<[keyof ClaudeUsageTotals, number]>) {
      if (value < this.totals[name]) continue;
      this.totals[name] = value;
      this.seen.add(name);
    }
    if (reading.requests !== undefined) this.requests = (this.requests ?? 0) + reading.requests;
    if (!this.seen.has("inputTokens") || !this.seen.has("outputTokens")) return null;
    if (this.baseline === null) {
      // The totals of a resumed conversation nobody recorded: this result
      // covers every turn it ever had, so it becomes the baseline and this
      // result reports nothing. Another result in the same run, from a turn
      // started for a note, reports what it grew by from here.
      this.baseline = { ...this.totals };
      return null;
    }
    const base = this.baseline;
    const grown = (name: keyof ClaudeUsageTotals) => this.totals[name] - base[name];
    return {
      inputTokens: grown("inputTokens"),
      ...(this.seen.has("cacheReadTokens") ? { cacheReadTokens: grown("cacheReadTokens") } : {}),
      ...(this.seen.has("cacheWriteTokens") ? { cacheWriteTokens: grown("cacheWriteTokens") } : {}),
      outputTokens: grown("outputTokens"),
      ...(this.requests === undefined ? {} : { requests: this.requests }),
      ...(this.seen.has("costUsd") ? { costUsd: grown("costUsd") } : {}),
    };
  }
}

/**
 * The main agent's model requests one by one, from Claude Code's stream.
 *
 * A run's totals say what it cost, not what for: whether a run's cache writes
 * paid for skill documents, screenshots or the model's own scripts can only be
 * read off the request each one arrived in. Each API request opens with
 * `message_start`, whose usage splits the input the way the cache bills it,
 * and closes with `message_delta`, whose `output_tokens` is the response's
 * final count. A subagent's requests carry a parent tool id and are left out,
 * as their context is not the conversation's. Tool names are noted as their
 * calls run and given to the next request, which is the one that sends their
 * results. Only names and counts are kept.
 */
export class ClaudeRequestLog {
  private readonly requests: RunRequestUsage[] = [];
  /** The request still streaming, when it is being recorded. */
  private current: RunRequestUsage | undefined;
  private pending: string[] = [];

  /** A tool call whose result the next request will carry. */
  toolCalled(name: string): void {
    if (name !== "" && this.pending.length < MAX_REQUEST_TOOLS) this.pending.push(name.slice(0, MAX_REQUEST_TOOL_CHARS));
  }

  /** Fold in one stream message. */
  observe(message: JsonRecord): void {
    if (message.type !== "stream_event" || message.parent_tool_use_id != null || !isRecord(message.event)) return;
    const event = message.event;
    if (event.type === "message_start") {
      const usage = isRecord(event.message) && isRecord(event.message.usage) ? event.message.usage : undefined;
      const input = usage === undefined ? undefined : tokenCount(usage.input_tokens);
      const after = this.pending;
      this.pending = [];
      this.current = undefined;
      if (usage === undefined || input === undefined || this.requests.length >= MAX_RECORDED_REQUESTS) return;
      const read = tokenCount(usage.cache_read_input_tokens);
      const written = tokenCount(usage.cache_creation_input_tokens);
      this.current = {
        inputTokens: input,
        ...(read === undefined ? {} : { cacheReadTokens: read }),
        ...(written === undefined ? {} : { cacheWriteTokens: written }),
        outputTokens: tokenCount(usage.output_tokens) ?? 0,
        ...(after.length === 0 ? {} : { after }),
      };
      this.requests.push(this.current);
      return;
    }
    if (event.type === "message_delta" && this.current !== undefined && isRecord(event.usage)) {
      const output = tokenCount(event.usage.output_tokens);
      if (output !== undefined) this.current.outputTokens = output;
    }
  }

  /** The requests so far, or undefined before the first. */
  snapshot(): RunRequestUsage[] | undefined {
    return this.requests.length === 0
      ? undefined
      : this.requests.map((request) => ({ ...request, ...(request.after === undefined ? {} : { after: [...request.after] }) }));
  }
}

/** What a request log names a tool call by: the Studio operation it asks for, else the tool. */
function requestToolLabel(name: string, args: JsonRecord): string {
  if (name === SKILL_TOOL_NAME) return skillLoadLabel(args);
  const operation = args.operation;
  return name === STUDIO_TOOL_NAME && typeof operation === "string" && (isKnownTool(operation) || isGatewayOperation(operation))
    ? operation
    : name;
}

const SKILL_NAME = /^[a-z0-9-]{1,63}$/;
/** A relative path of plain segments, as the skill library itself accepts: no `.` or `..`. */
const SKILL_RESOURCE = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/**
 * A skill load named by its documents, `load_skill roblox-animation-vfx:
 * vfx-design, vfx-craft`, so a run's log shows which guidance each request
 * paid to write: the documents a run needs are what splitting a skill into
 * topics is meant to change. A call that does not name them plainly is
 * logged as the bare tool.
 */
function skillLoadLabel(args: JsonRecord): string {
  const skill = args.name;
  if (typeof skill !== "string" || !SKILL_NAME.test(skill)) return SKILL_TOOL_NAME;
  const requested: unknown[] = Array.isArray(args.resources) && args.resources.length > 0
    ? args.resources
    : [typeof args.resource === "string" && args.resource !== "" ? args.resource : "SKILL.md"];
  if (!requested.every((resource) => typeof resource === "string" && resource.length <= 200 && SKILL_RESOURCE.test(resource))) {
    return `${SKILL_TOOL_NAME} ${skill}`;
  }
  const documents = (requested as string[]).map((resource) => (resource.split("/").pop() ?? resource).replace(/\.(md|lua)$/i, ""));
  return `${SKILL_TOOL_NAME} ${skill}: ${documents.join(", ")}`;
}

function assistantText(message: JsonRecord): string {
  if (message.parent_tool_use_id != null) return "";
  const payload = message.message;
  if (!isRecord(payload) || !Array.isArray(payload.content)) return "";
  return payload.content
    .filter((block): block is JsonRecord => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
}

/** The text of a user message, as Claude Code echoes it. */
function userMessageText(message: JsonRecord): string {
  const payload = message.message;
  if (!isRecord(payload)) return "";
  if (typeof payload.content === "string") return payload.content;
  if (!Array.isArray(payload.content)) return "";
  return payload.content
    .filter((block): block is JsonRecord => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** What one run needs to hear from the session it is using. */
type RunBinding = {
  invoke(name: string, args: JsonRecord): Promise<WorkbenchMcpToolResult>;
  message(message: JsonRecord): void;
  /** The process ended or its pipes broke; the session is gone. */
  closed(error: Error): void;
};

/**
 * One Claude Code process, its loopback MCP server, and the private directory
 * holding that server's credentials.
 *
 * It outlives a run when a chat store holds it: the next message in the same
 * chat is written to the same process, so Claude still has every tool result
 * it read. Whatever run is current is bound to it; output and tool calls
 * arriving with no run bound are refused or ignored.
 *
 * The skill cache lives here rather than in a run for the same reason: what an
 * earlier message loaded is still in this process's context, so the next
 * message gets a pointer instead of the document again. When Claude Code
 * compacts that context, the cache is cleared with it.
 */
export class ClaudeSession {
  /** The settings the process was started with; a run with different ones needs a new process. */
  readonly key: string;
  /** The prompt of the last run that finished cleanly on this session. */
  lastPrompt: string | null = null;
  /** The main agent's model, as Claude Code announced it at the start of a turn. */
  mainModel: string | null = null;
  /** The context window Claude Code last reported for that model, kept for the next run. */
  contextWindow: number | null = null;
  /**
   * Claude Code's running usage totals for the conversation this process
   * holds, as of its latest result. Each run reports only what they grew by
   * while it ran. A new conversation starts from nothing; a resumed one starts
   * from the totals saved with it, since Claude Code counts every earlier turn
   * of a session it resumes.
   */
  readonly usageTotals: ClaudeUsageTotals = {
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0,
  };
  /**
   * Whether `usageTotals` is what Claude Code will report. False for a resumed
   * session whose totals were not saved: until a result says what they are, a
   * run cannot tell its own usage from the whole conversation's, and reports
   * none rather than the conversation's figures as its own.
   */
  usageTotalsKnown = true;
  /** Skill documents delivered into this process's conversation and still in it. */
  readonly skills: SkillToolRunner;
  /** The saved Claude Code session this process writes to, or null when none is kept. */
  sessionId: string | null = null;

  private binding: RunBinding | null = null;
  private dead = false;
  private stderrTail = "";
  private exitReason = "unknown";
  private closing: Promise<void> | null = null;

  private constructor(
    key: string,
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly server: WorkbenchMcpServerHandle,
    private readonly workingDirectory: string,
    skills: SkillToolRunner,
  ) {
    this.key = key;
    this.skills = skills;
  }

  get alive(): boolean {
    return !this.dead;
  }

  static async open(
    options: ClaudePlannerOptions,
    key: string,
    autoPlaytest: boolean,
    signal: AbortSignal,
    ref: SessionRef | null = null,
    slashCommands = false,
    webSearch = false,
    projectInstructions?: string,
  ): Promise<ClaudeSession> {
    let session: ClaudeSession | null = null;
    const server = await startWorkbenchMcpServer({
      tools: workbenchMcpTools(options),
      invoke: async (name, args) => session?.binding
        ? session.binding.invoke(name, args)
        : { ok: false, text: "No Roqer run is active. End this turn." },
    });
    let workingDirectory: string | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      workingDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-claude-"));
      if (signal.aborted) throw new Error("Run was cancelled.");
      const configPath = await writeMcpConfig(workingDirectory, server);
      const systemPromptPath = await writeSystemPrompt(workingDirectory, systemPrompt(options, autoPlaytest, webSearch, projectInstructions));
      if (signal.aborted) throw new Error("Run was cancelled.");
      child = await options.launcher.launch(buildArguments(options, configPath, systemPromptPath, ref, slashCommands, webSearch));
      session = new ClaudeSession(key, child, server, workingDirectory, createSkillToolRunner(options.skillLibrary));
      session.sessionId = ref?.id ?? null;
      if (ref?.resume === true) {
        if (ref.usage == null) session.usageTotalsKnown = false;
        else Object.assign(session.usageTotals, ref.usage);
      }
      session.attach();
      if (signal.aborted) throw new Error("Run was cancelled.");
      return session;
    } catch (error) {
      if (session) await session.close();
      else {
        child?.kill();
        await server.close().catch(() => undefined);
        if (workingDirectory) await fs.rm(workingDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  bind(binding: RunBinding | null): void {
    this.binding = binding;
  }

  writeUserMessage(content: unknown[]): void {
    this.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
  }

  /** Stop the process and remove its credentials. Safe to call more than once. */
  close(): Promise<void> {
    this.dead = true;
    this.binding = null;
    this.closing ??= (async () => {
      this.child.kill();
      await this.server.close().catch(() => undefined);
      await fs.rm(this.workingDirectory, { recursive: true, force: true }).catch(() => undefined);
    })();
    return this.closing;
  }

  private attach(): void {
    const child = this.child;
    const broken = (error: unknown) => this.end(error instanceof Error ? error : new Error(String(error)));
    child.on("error", broken);
    child.stdin.on("error", broken);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-2000);
    });
    child.once("exit", (code, signal) => {
      this.exitReason = String(signal ?? code ?? "unknown");
    });

    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    // readline re-emits an input error on the interface, and an interface
    // with no listener throws it out of the emit. Take it here so a broken
    // pipe ends the session instead of escaping as an uncaught exception.
    lines.on("error", broken);
    child.stdout.on("error", broken);
    // Settle on end-of-output rather than on "exit": the process can exit
    // while its final lines, the `result` among them, are still buffered.
    lines.once("close", () => {
      const detail = this.stderrTail.trim();
      this.end(new Error(`Claude Code exited (${this.exitReason}).${detail ? ` ${detail}` : ""}`));
    });
    lines.on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message)) return;
      // Compaction replaces what the model was given with a summary of it, so
      // a pointer to a skill loaded before this line would point at nothing.
      if (message.type === "system" && message.subtype === "compact_boundary") this.skills.clearCache();
      this.binding?.message(message);
    });
  }

  private end(error: Error): void {
    this.dead = true;
    const binding = this.binding;
    this.binding = null;
    binding?.closed(error);
  }
}

/** What the run says while Claude Code compacts the conversation. */
export const COMPACTING_LABEL = "Compacting the conversation";
const COMPACTING_DETAIL = "Claude Code is summarizing earlier work to make room in the context. This can take a minute or two.";

export type CompactionUpdate =
  | { kind: "started" }
  | { kind: "finished" }
  | { kind: "failed" }
  | { kind: "compacted"; preTokens: number | null; postTokens: number | null; durationMs: number | null };

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * What a Claude Code message says about compaction, or null for any other
 * message: `status: "compacting"` when it starts, a status carrying
 * `compact_result` when it ends, and `compact_boundary` with its figures.
 */
export function compactionUpdate(message: JsonRecord): CompactionUpdate | null {
  if (message.type !== "system") return null;
  if (message.subtype === "status") {
    if (message.status === "compacting") return { kind: "started" };
    if (typeof message.compact_result === "string") return message.compact_result === "success" ? { kind: "finished" } : { kind: "failed" };
    return null;
  }
  if (message.subtype === "compact_boundary") {
    const metadata = isRecord(message.compact_metadata) ? message.compact_metadata : {};
    return {
      kind: "compacted",
      preTokens: count(metadata.pre_tokens),
      postTokens: count(metadata.post_tokens),
      durationMs: count(metadata.duration_ms),
    };
  }
  return null;
}

/**
 * What Claude Code says about the work it runs in the background: at
 * ultracode, a dynamic workflow. `running` is the whole list of what is still
 * running, sent each time it changes.
 */
export type BackgroundTaskUpdate =
  | { kind: "running"; taskIds: string[] }
  | { kind: "started"; description: string }
  | { kind: "progress"; description: string }
  | { kind: "ended"; status: string; summary: string };

export function backgroundTaskUpdate(message: JsonRecord): BackgroundTaskUpdate | null {
  if (message.type !== "system") return null;
  const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 300) : "";
  if (message.subtype === "background_tasks_changed") {
    const tasks = Array.isArray(message.tasks) ? message.tasks.filter(isRecord) : [];
    return { kind: "running", taskIds: tasks.map((task) => text(task.task_id)).filter((id) => id !== "") };
  }
  if (message.subtype === "task_started") return { kind: "started", description: text(message.description) || "A workflow" };
  if (message.subtype === "task_progress") return { kind: "progress", description: text(message.description) };
  if (message.subtype === "task_notification") {
    return { kind: "ended", status: text(message.status) || "ended", summary: text(message.summary) };
  }
  return null;
}

/** "180k tokens of earlier work summarized in 48 s", with whatever Claude Code reported. */
export function compactedDetail(update: Extract<CompactionUpdate, { kind: "compacted" }>): string {
  const tokens = update.preTokens === null
    ? "Earlier work"
    : `${update.preTokens >= 1_000 ? `${Math.round(update.preTokens / 1_000)}k` : update.preTokens} tokens of earlier work`;
  const time = update.durationMs === null ? "" : ` in ${Math.max(1, Math.round(update.durationMs / 1_000))} s`;
  return `${tokens} summarized${time}.`;
}

/**
 * Every setting baked into a Claude Code process when it starts. The Studio
 * place is part of it: a conversation that read one place's scripts and parts
 * would carry them into a run against another.
 */
function sessionKey(
  options: ClaudePlannerOptions,
  { autoPlaytest, instanceId, webSearch, projectInstructions }: Pick<PlannerContext, "autoPlaytest" | "instanceId" | "webSearch" | "projectInstructions">,
): string {
  return JSON.stringify([
    instanceId,
    options.model, options.supportsEffort ? options.effort : null, autoPlaytest,
    options.agent.id, options.agent.version, options.blender === true, options.referenceClips === true,
    options.externalMcp === true, webSearch === true, options.imageGeneration === true, options.thinkingSummaries === true,
    // The project's instructions are fixed when the session starts, so an
    // edit starts a new one. None adds nothing, so a key from before they
    // existed still matches.
    ...(projectInstructions === undefined ? [] : [projectInstructions]),
  ]);
}

export type ClaudeSessionStore = ProviderSessionStore<ClaudeSession>;

/** Told to a resumed session whose chat now points at a different Studio place. */
const PLACE_CHANGED_NOTICE =
  "[Roqer: this chat is now connected to a different Studio place than in your earlier turns. What you read before describes the other place; read this one before relying on it.]";

/**
 * Where Claude Code keeps a saved session: its config directory, then the
 * working directory with every character other than a letter or digit made a
 * dash. Used only to notice a session that is gone (deleted, or saved under a
 * different config directory) before resuming it fails.
 */
export function claudeSessionFile(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const configDirectory = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(configDirectory, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

async function savedSessionExists(cwd: string, sessionId: string): Promise<boolean> {
  try {
    return (await fs.stat(claudeSessionFile(cwd, sessionId))).isFile();
  } catch {
    return false;
  }
}

/** Claude Code's answer when `--resume` names a session it does not have. */
const MISSING_SESSION = /no conversation found/i;

/**
 * A model-driven planner backed by the user's Claude subscription.
 *
 * Claude Code owns the credential and the agent loop; Roqer supplies the
 * bounded tools it may call over a loopback MCP server. Studio
 * calls route back into the run engine's policy and approval checks; skill
 * reads stay inside the client agent bundle.
 *
 * Given a `sessions` store and a `chatId`, the process is kept for the chat's
 * next message instead of being stopped when the run ends.
 */
export function createClaudePlanner(options: ClaudePlannerOptions): Planner {
  const planner = createClaudePlannerWith(options);
  if (options.thinkingSummaries !== true) return planner;
  return {
    ...planner,
    async run(context: PlannerContext): Promise<string> {
      try {
        return await planner.run(context);
      } catch (error) {
        // Refused at start-up, before the model saw anything: tried once more
        // without the flag, so a Claude Code that drops it still runs.
        if (context.signal.aborted || !refusedThinkingDisplay(error)) throw error;
        options.onThinkingDisplayRefused?.();
        return createClaudePlannerWith({ ...options, thinkingSummaries: false }).run(context);
      }
    },
  };
}

function createClaudePlannerWith(options: ClaudePlannerOptions): Planner {
  return {
    id: "claude-code",
    // A note's pictures go to Claude Code in the same user message as its words.
    notePictures: true,
    async run(context: PlannerContext): Promise<string> {
      if (context.signal.aborted) throw new Error("Run was cancelled.");
      context.progress("Connecting to Claude", "Using your managed Claude Code sign-in");
      const waitingLabel = `Thinking with ${options.modelName ?? "Claude"}`;
      const account = await options.getStatus();
      if (account.kind !== "signed-in") throw new Error(account.message);
      if (context.signal.aborted) throw new Error("Run was cancelled.");

      const completion = deferred<string>();
      // Startup can still be awaiting filesystem/process work when cancellation
      // rejects this promise. Observe it now; the run still awaits it below.
      void completion.promise.catch(() => undefined);
      const prose = createProseStream((text) => context.say(text));
      let session: ClaudeSession | undefined;
      let settled = false;
      let succeeded = false;
      let streaming = false;
      let turnProseStart = 0;
      /** What the API response in progress has streamed, for the waiting line's count. */
      let responseCharacters = 0;
      /**
       * The thinking the API response in progress has done, as Claude Code
       * estimates it. A model whose thinking is not shown streams none of it
       * as text, so without this a long think reads as no progress at all.
       */
      let responseThinkingTokens = 0;
      /** The thinking tokens Claude reported for this run's finished responses. */
      let runThinkingTokens = 0;
      /** The latest main-agent response's context, as Claude Code reported it. */
      let contextReading: { usedTokens: number; model: string | null } | null = null;
      /** This run's share of the session's usage, from the moment the session is bound. */
      let runUsage: ClaudeRunUsage | undefined;
      /** The same usage request by request. */
      const requestLog = new ClaudeRequestLog();
      /**
       * Notes written to Claude Code that the model has not been given yet.
       * Claude Code echoes a user message when it puts it in front of the
       * model: mid-turn beside the next tool result, or, when the turn ends
       * first, as the start of a turn of its own. Notes queued together can
       * come back as one echo, so each is found by its text.
       */
      const unread: string[] = [];
      /** After a turn ended with notes unread: waiting for the turn Claude Code starts for them. */
      let noteTurn: ReturnType<typeof setTimeout> | null = null;
      /** The background work Claude Code last said is running: at ultracode, its workflows. */
      let backgroundTasks: string[] = [];
      /**
       * A turn ended while a workflow still ran. Claude Code starts a turn of
       * its own when the workflow finishes, to read what it found, and the run
       * goes on until that turn ends too.
       */
      let awaitingWorkflow = false;
      /** After the last workflow finished: waiting for the turn Claude Code starts for it. */
      let workflowTurn: ReturnType<typeof setTimeout> | null = null;
      /**
       * A workflow ended during the current turn. Claude Code still starts a
       * turn to read it, even when it finished before this turn's result.
       */
      let workflowEndedThisTurn = false;
      /**
       * Holds the stall clock while a workflow runs: its sub-agents' replies
       * do not stream, and one long one on a large model can outlast it.
       */
      const workflowHold: { release: (() => void) | null } = { release: null };
      /** What the last turn's result said, for a run that ends between turns. */
      let lastSummary = "";
      let notePoll: ReturnType<typeof setInterval> | null = null;
      const sendNotes = (notes: readonly SteerNote[]) => {
        const texts = notes.map((note) => steerText(note.text));
        unread.push(...texts);
        // Each note's words, then every picture sent with them, in one user
        // message: Claude Code shows the model all of it at its next step.
        session!.writeUserMessage([
          ...notes.map((note, index) => ({ type: "text", text: note.context === undefined ? texts[index] : `${texts[index]}\n\n${note.context}` })),
          ...notes.flatMap((note) => note.images.map((image) => ({
            type: "image",
            source: { type: "base64", media_type: image.mediaType, data: image.data },
          }))),
        ]);
        const pictures = notes.reduce((total, note) => total + note.images.length, 0);
        const withPictures = pictures === 0 ? "" : ` with ${pictures === 1 ? "a picture" : `${pictures} pictures`}`;
        context.status(`Sent your note to Claude${withPictures}`, notes.length === 1 ? notes[0].text : `${notes.length} notes sent.`);
      };
      /**
       * Hand queued notes to Claude Code now rather than at the end of the
       * turn. It queues them and shows them to the model at its next step,
       * the way a message typed into Claude Code mid-turn reaches it. They
       * count as delivered only once Claude Code echoes them.
       */
      const deliverNotes = () => {
        if (settled || session === undefined) return;
        const notes = context.takeNotes?.({ confirmLater: true }) ??
          context.takeSteers({ confirmLater: true }).map((text): SteerNote => ({ text, images: [] }));
        if (notes.length > 0) sendNotes(notes);
      };
      const noteEchoed = (message: JsonRecord) => {
        let echoed = userMessageText(message);
        let read = 0;
        for (let index = 0; index < unread.length;) {
          const at = echoed.indexOf(unread[index]);
          if (at < 0) {
            index += 1;
            continue;
          }
          // Taken out of the echo, so two identical notes need two copies in it.
          echoed = echoed.slice(0, at) + echoed.slice(at + unread[index].length);
          unread.splice(index, 1);
          read += 1;
        }
        if (read === 0) return;
        context.steersRead?.(read);
        if (noteTurn !== null) {
          // The turn Claude Code started for them: its reply is this run's too.
          clearTimeout(noteTurn);
          noteTurn = null;
          streaming = false;
          prose.beginSegment();
          turnProseStart = prose.text().length;
        }
      };

      const finish = (summary: string) => {
        if (settled) return;
        settled = true;
        succeeded = true;
        completion.resolve(summary);
      };
      // Every failure also stops the process at once, so a model mid-turn
      // cannot keep acting on a run that has already ended.
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        completion.reject(error);
        void session?.close();
      };

      const stallMs = options.stallMs ?? DEFAULT_STALL_MS;
      const watchdog = watchProgress(context.signal, stallMs);
      // Claude Code has no turn bound of Roqer's, so a model that goes quiet
      // would otherwise hold the run open, on the user's own allowance, until
      // someone pressed stop.
      const onStall = () => {
        if (!watchdog.stalled) return;
        const stall = describeStall(Math.round(stallMs / 1000), context.changes());
        context.status("Model stopped making progress", stall);
        fail(new Error(stall));
      };
      watchdog.signal.addEventListener("abort", onStall, { once: true });
      const onAbort = () => fail(new Error("Run was cancelled."));
      context.signal.addEventListener("abort", onAbort, { once: true });

      const invokeTool = createWorkbenchToolInvoker(context, {
        ...options,
        // Tools are only reachable through a session this run has bound.
        skills: () => session!.skills,
        escapeResult: ESCAPE_RESULT,
        settled: () => settled,
        fail,
      });

      const limitWarnings = new LimitWarnings("Claude", (label, detail) => context.status(label, detail));
      /** Wait for the turn Claude Code starts for a finished workflow; one that never starts ends the run with what it has. */
      const awaitWorkflowTurn = () => {
        if (workflowTurn !== null) return;
        workflowTurn = setTimeout(() => {
          workflowTurn = null;
          finish(prose.text().trim() || lastSummary || "Claude finished the turn.");
        }, options.noteTurnTimeoutMs ?? NOTE_TURN_TIMEOUT_MS);
      };
      const onMessage = (message: JsonRecord) => {
        if (settled || context.signal.aborted) return;
        // Any output is progress: with partial messages on, thinking streams
        // as events too, so a long silent-looking turn is still talking.
        watchdog.progressed();

        if (message.type === "user") {
          // Tool results come back as user messages too; only echoes matter.
          if (message.isReplay === true) noteEchoed(message);
          return;
        }

        if (message.type === "rate_limit_event") {
          // A reached limit ends the turn with Claude Code's own message,
          // which says when it resets; this is only the warning before it.
          const warning = claudeLimitWarning(message.rate_limit_info);
          if (warning !== null) limitWarnings.warn(warning);
          return;
        }

        const task = backgroundTaskUpdate(message);
        if (task !== null) {
          if (task.kind === "started") context.status("Started a workflow", task.description);
          else if (task.kind === "progress" && task.description !== "") context.progress(`Workflow: ${task.description}`);
          else if (task.kind === "ended") {
            workflowEndedThisTurn = true;
            context.status(task.status === "completed" ? "Workflow finished" : `Workflow ${task.status}`, task.summary);
          } else if (task.kind === "running") {
            backgroundTasks = task.taskIds;
            if (backgroundTasks.length > 0 && workflowHold.release === null) workflowHold.release = watchdog.hold();
            if (backgroundTasks.length === 0 && workflowHold.release !== null) {
              workflowHold.release();
              workflowHold.release = null;
            }
            if (backgroundTasks.length === 0 && awaitingWorkflow) awaitWorkflowTurn();
          }
          return;
        }

        // Claude Code compacting the conversation says "compacting" when it
        // starts (and every 30 s while it works), then reports how it went.
        // Without this the run looks stuck for as long as it takes.
        const compaction = compactionUpdate(message);
        if (compaction !== null) {
          if (compaction.kind === "started") {
            context.progress(COMPACTING_LABEL, COMPACTING_DETAIL);
          } else if (compaction.kind === "failed") {
            context.status("Compacting the conversation did not finish", "Claude Code carries on with the conversation as it was.");
            context.progress(waitingLabel);
          } else if (compaction.kind === "compacted") {
            context.status("Compacted the conversation", compactedDetail(compaction));
            context.progress(waitingLabel);
          }
          return;
        }

        if (message.type === "system" && message.subtype === "init") {
          // Claude Code announces its tools at the start of every turn, so a
          // kept session is checked again on each message it carries.
          const tools = Array.isArray(message.tools) ? message.tools : [];
          if (!qualifiedToolNames(options).every((name) => tools.includes(name))) {
            fail(new Error("Claude Code did not load the Roqer tools."));
            return;
          }
          if (session !== undefined && typeof message.model === "string") session.mainModel = message.model;
          workflowEndedThisTurn = false;
          if (awaitingWorkflow) {
            // The turn Claude Code started for a finished workflow: its reply is this run's too.
            awaitingWorkflow = false;
            if (workflowTurn !== null) clearTimeout(workflowTurn);
            workflowTurn = null;
            streaming = false;
            prose.beginSegment();
            turnProseStart = prose.text().length;
          }
          context.progress(waitingLabel);
          return;
        }

        const thinking = thinkingTokensDelta(message);
        if (thinking !== null) {
          // With reasoning summaries on, Claude Code estimates the summary,
          // not the thinking behind it, which runs many times longer: only
          // Claude's own figure at the end of each response is counted then.
          if (options.thinkingSummaries === true) return;
          responseThinkingTokens += thinking;
          context.outputTokens(estimateTurnOutputTokens(responseCharacters) + responseThinkingTokens, false);
          context.reasoningTokens?.(runThinkingTokens + responseThinkingTokens, false);
          return;
        }

        if (message.type === "stream_event") {
          requestLog.observe(message);
          const output = streamedOutput(message);
          if (output?.start) {
            responseCharacters = 0;
            // A response that ended without its own thinking figure keeps its
            // estimate, so the run's total never goes down between responses.
            runThinkingTokens += responseThinkingTokens;
            responseThinkingTokens = 0;
          }
          const reasoning = streamedReasoning(message);
          // A summary of the reasoning is not output the model wrote.
          if (output?.characters !== undefined && !(options.thinkingSummaries === true && reasoning !== null)) {
            responseCharacters += output.characters;
            context.outputTokens(estimateTurnOutputTokens(responseCharacters) + responseThinkingTokens, false);
          }
          if (output?.exact !== undefined) context.outputTokens(output.exact, true);
          // A finished response's own figure replaces the estimate for it.
          const thought = responseThinkingTotal(message);
          if (thought !== null) {
            runThinkingTokens += thought;
            responseThinkingTokens = 0;
            context.reasoningTokens?.(runThinkingTokens, true);
          }
          if (reasoning !== null) context.thinking?.(reasoning);
          const chunk = streamedProse(message);
          if (chunk === null) return;
          streaming = true;
          if (chunk.start) prose.beginSegment();
          else prose.push(chunk.text);
          return;
        }

        if (message.type === "assistant") {
          const reading = claudeContextUsage(message);
          if (reading !== null) {
            contextReading = reading;
            context.contextUsage(reading.usedTokens, session?.contextWindow ?? null);
          }
          // A search or a page read is Claude Code's own doing, outside Roqer's
          // tools, so this is where the run's activity learns of it.
          for (const use of webToolUses(message)) context.status(use.label, use.detail);
          // Only the fallback when partial messages are unavailable; the
          // streamed deltas already carry the same text.
          if (streaming) return;
          prose.beginSegment();
          prose.push(assistantText(message));
          return;
        }

        if (message.type === "result") {
          // Before the error check: a failed turn was still spent.
          const usage = runUsage?.observe(message);
          const perRequest = requestLog.snapshot();
          if (usage) context.runUsage(perRequest === undefined ? usage : { ...usage, perRequest });
          if (runUsage?.totalsRecorded === true && session?.sessionId != null && registry !== undefined) {
            // The totals now match what Claude Code reports for this session,
            // so the next process to resume it can tell its own run apart.
            session.usageTotalsKnown = true;
            void registry.store.update(registry.chatId, {
              sessionId: session.sessionId, usage: { ...session.usageTotals },
            });
          }
          if (session !== undefined) {
            session.contextWindow = claudeContextWindow(message, [session.mainModel, contextReading?.model ?? null]) ?? session.contextWindow;
          }
          if (contextReading !== null) context.contextUsage(contextReading.usedTokens, session?.contextWindow ?? null);
          const summary = typeof message.result === "string" ? message.result : "";
          if (message.is_error === true || message.subtype !== "success") {
            fail(new Error(summary || `Claude Code ended the turn (${String(message.subtype)}).`));
            return;
          }
          if (prose.text().length === turnProseStart && summary.trim()) prose.push(summary.trim());
          // A result ends one user turn, not the stream-json session. A note
          // still queued here, or written too late for this turn, is given
          // to the model in a turn Claude Code starts for it, and the run
          // goes on until that turn ends too.
          deliverNotes();
          lastSummary = summary.trim();
          const ended = () => finish(prose.text().trim() || summary.trim() || "Claude finished the turn.");
          if (backgroundTasks.length > 0 || workflowEndedThisTurn) {
            // A workflow is still running, or ended during this turn: Claude
            // Code starts a turn to read it, and the run ends with that turn.
            awaitingWorkflow = true;
            workflowEndedThisTurn = false;
            if (backgroundTasks.length > 0) context.progress("Waiting for the workflow", "Claude reads what it found when it finishes.");
            else awaitWorkflowTurn();
            return;
          }
          if (unread.length === 0) {
            ended();
            return;
          }
          // A turn that ended without taking the notes leaves its wait behind:
          // cleared here, so the run waits one more turn for them rather than
          // however many turns Claude Code chooses to start.
          if (noteTurn !== null) clearTimeout(noteTurn);
          noteTurn = setTimeout(() => {
            noteTurn = null;
            // Never started: the run ends, its unread notes are shown as not
            // delivered, and the process is closed below so it cannot answer
            // them with no run to show it.
            ended();
          }, options.noteTurnTimeoutMs ?? NOTE_TURN_TIMEOUT_MS);
        }
      };

      const chatId = options.sessions !== undefined ? options.chatId : undefined;
      const registry = options.registry !== undefined && options.chatId !== undefined
        ? { store: options.registry, chatId: options.chatId }
        : undefined;
      const key = sessionKey(options, context);
      /** How the first message is written: to a live process, a resumed saved session, or a new one. */
      let opening: "live" | "resumed" | "new" = "new";
      /** The saved session this run writes to, if sessions are saved. */
      let saved = registry === undefined ? undefined : await registry.store.get(registry.chatId);
      try {
        // A kept process is used only when it has seen exactly this chat so
        // far, under the settings this run asks for. Any other is closed;
        // its saved session is resumed below, so nothing it held is lost.
        const kept = chatId === undefined ? undefined : options.sessions!.take(chatId);
        if (kept !== undefined) {
          const current = kept.alive && kept.key === key && kept.lastPrompt !== null &&
            continuesConversation(context.conversation, kept.lastPrompt) &&
            (saved === undefined || kept.sessionId === saved.sessionId);
          if (current) {
            session = kept;
            opening = "live";
          } else await kept.close();
        }
        if (session === undefined && saved !== undefined && !(await savedSessionExists(options.cwd, saved.sessionId))) {
          // The saved conversation is gone; start a new one from the replay.
          await registry!.store.forget(registry!.chatId);
          saved = undefined;
        }
        if (session === undefined && saved !== undefined) {
          session = await ClaudeSession.open(
            options, key, context.autoPlaytest, context.signal,
            { id: saved.sessionId, resume: true, usage: saved.usage }, false, context.webSearch, context.projectInstructions,
          );
          opening = "resumed";
        }
        if (session === undefined) {
          const ref = registry === undefined ? null : { id: randomUUID(), resume: false };
          session = await ClaudeSession.open(options, key, context.autoPlaytest, context.signal, ref, false, context.webSearch, context.projectInstructions);
        }
        if (settled) return await completion.promise;
        if (context.signal.aborted) throw new Error("Run was cancelled.");
        // A kept process is already connected, so there is nothing to wait for
        // but the model.
        if (opening === "live") context.progress(waitingLabel);

        runUsage = new ClaudeRunUsage(session.usageTotals, session.usageTotalsKnown);
        session.bind({
          invoke: async (name, args) => {
            requestLog.toolCalled(requestToolLabel(name, args));
            // A tool call is Roqer's time, not the model's: an approval or a
            // question can wait on the user indefinitely without anything being stuck.
            const release = watchdog.hold();
            try {
              return await invokeTool(name, args);
            } finally {
              release();
              // Written before the result goes back, so a note sent while
              // this call ran is with the model at its very next step.
              deliverNotes();
            }
          },
          message: onMessage,
          closed: (error) => {
            if (registry !== undefined && opening === "resumed" && MISSING_SESSION.test(error instanceof Error ? error.message : String(error))) {
              void registry.store.forget(registry.chatId);
              fail(new Error("Claude Code no longer has this chat's saved conversation. Send the message again to start a new one from the chat's history."));
              return;
            }
            fail(error);
          },
        });
        const skills = session.skills;
        const isLoaded = (name: string) => skills.isLoaded(name);
        const text = opening === "live"
          ? buildFollowUpPrompt(context.conversation, context.prompt, isLoaded)
          : opening === "resumed"
            ? buildResumePrompt(
              context.conversation, context.prompt, saved!.lastPrompt, isLoaded,
              saved!.instanceId !== null && saved!.instanceId !== context.instanceId ? [PLACE_CHANGED_NOTICE] : [],
            )
            : buildConversationPrompt(context.conversation, context.prompt);
        if (registry !== undefined && session.sessionId !== null) {
          // Recorded before the model answers: from here on the saved session
          // holds this prompt, whatever becomes of the run.
          await registry.store.update(registry.chatId, {
            sessionId: session.sessionId, lastPrompt: context.prompt, instanceId: context.instanceId, model: options.model,
          });
        }
        notePoll = setInterval(deliverNotes, options.notePollMs ?? NOTE_POLL_MS);
        session.writeUserMessage([
          {
            type: "text",
            text,
          },
          ...context.images.map((image) => ({
            type: "image",
            source: { type: "base64", media_type: image.mediaType, data: image.data },
          })),
        ]);

        return await completion.promise;
      } finally {
        if (notePoll !== null) clearInterval(notePoll);
        if (noteTurn !== null) clearTimeout(noteTurn);
        if (workflowTurn !== null) clearTimeout(workflowTurn);
        workflowHold.release?.();
        context.signal.removeEventListener("abort", onAbort);
        watchdog.signal.removeEventListener("abort", onStall);
        watchdog.stop();
        if (session !== undefined) {
          session.bind(null);
          if (succeeded && chatId !== undefined && session.alive && unread.length === 0 && backgroundTasks.length === 0) {
            session.lastPrompt = context.prompt;
            options.sessions!.put(chatId, session);
          } else {
            await session.close();
          }
        }
      }
    },
  };
}

/** `noSession`: the chat has no saved Claude conversation to compact, so the caller compacts it another way. */
export type ClaudeCompaction =
  | { ok: true; preTokens: number | null; postTokens: number | null }
  | { ok: false; message: string; noSession?: true };

/** How long a compaction may take; summarizing a full context is one long model call. */
const COMPACT_TIMEOUT_MS = 10 * 60_000;
const COMPACT_STOPPED = "Compacting was stopped. The conversation is unchanged.";

/**
 * Compact one chat's saved conversation now, the way `/compact` does in
 * Claude Code, instead of waiting for Claude Code to do it when the context
 * fills.
 *
 * A run's process never takes slash commands, so the chat's live process (if
 * any) is closed and a short-lived one resumes the saved session with them
 * allowed, sends `/compact`, and exits. The next run resumes the compacted
 * session. The caller makes sure no run is using the chat.
 */
export async function compactClaudeChat(
  options: ClaudePlannerOptions & { chatId: string; registry: ClaudeSessionRegistry; signal?: AbortSignal },
): Promise<ClaudeCompaction> {
  // Already stopping: a compaction started now would outlive what asked for it.
  if (options.signal?.aborted === true) return { ok: false, message: COMPACT_STOPPED };
  const saved = await options.registry.get(options.chatId);
  if (saved === undefined || !(await savedSessionExists(options.cwd, saved.sessionId))) {
    // Claude Code clears old transcripts itself; a record of one it no longer
    // has is forgotten, as a run would.
    if (saved !== undefined) await options.registry.forget(options.chatId);
    return { ok: false, message: "This chat has no saved Claude conversation to compact.", noSession: true };
  }
  const account = await options.getStatus();
  if (account.kind !== "signed-in") return { ok: false, message: account.message };

  const live = options.sessions?.take(options.chatId);
  if (live !== undefined) await live.close();

  const controller = new AbortController();
  // Stopping (Roqer quitting) closes the compaction's process with it. The
  // listener is dropped when this compaction ends: the signal it listens to is
  // the app's own and outlives every compaction.
  const stop = () => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  const forget = () => options.signal?.removeEventListener("abort", stop);
  const session = await ClaudeSession.open(
    { ...options, model: saved.model ?? options.model }, "compact", false, controller.signal,
    { id: saved.sessionId, resume: true, usage: saved.usage }, true,
  ).catch((error: unknown) => {
    forget();
    throw error;
  });
  // Compacting spends tokens on the saved conversation, so the totals the next
  // run measures itself against are recorded here too. Whatever ends the
  // compaction without recording them leaves them cleared rather than stale:
  // the next run then reports no usage instead of counting this one as its own.
  let recorded = false;
  const recordUsage = (usage: ClaudeUsageTotals | null) => {
    recorded = true;
    void options.registry.update(options.chatId, { sessionId: saved.sessionId, usage });
  };
  try {
    return await new Promise<ClaudeCompaction>((resolve) => {
      let preTokens: number | null = null;
      let postTokens: number | null = null;
      let boundary = false;
      const timer = setTimeout(() => resolve({ ok: false, message: "Compacting took too long and was stopped. The conversation is unchanged." }), COMPACT_TIMEOUT_MS);
      const done = (result: ClaudeCompaction) => {
        clearTimeout(timer);
        resolve(result);
      };
      controller.signal.addEventListener("abort", () => done({ ok: false, message: COMPACT_STOPPED }), { once: true });
      session.bind({
        invoke: async () => ({ ok: false, text: "No Roqer run is active. End this turn." }),
        message: (message) => {
          if (message.type === "system" && message.subtype === "compact_boundary") {
            boundary = true;
            const metadata = isRecord(message.compact_metadata) ? message.compact_metadata : {};
            preTokens = tokenCount(metadata.pre_tokens) ?? null;
            postTokens = tokenCount(metadata.post_tokens) ?? null;
            return;
          }
          if (message.type !== "result") return;
          recordUsage(completeUsageTotals(claudeResultUsage(message)?.totals));
          if (boundary) done({ ok: true, preTokens, postTokens });
          else {
            const detail = typeof message.result === "string" && message.result.trim() !== "" ? ` ${message.result.trim()}` : "";
            done({ ok: false, message: `Claude Code did not compact the conversation.${detail}` });
          }
        },
        closed: (error) => done({ ok: false, message: error.message }),
      });
      session.writeUserMessage([{ type: "text", text: "/compact" }]);
    });
  } finally {
    forget();
    if (!recorded) recordUsage(null);
    await session.close();
  }
}
