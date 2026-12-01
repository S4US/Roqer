import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import os from "node:os";

import {
  CLAUDE_TOOL_CALL_TIMEOUT_MS, claudeContextUsage, claudeContextWindow, claudeResultUsage, ClaudeRunUsage, claudeSessionFile,
  compactClaudeChat, createClaudePlanner, streamedOutput, streamedReasoning, thinkingTokensDelta, responseThinkingTotal,
  compactionUpdate, compactedDetail, COMPACTING_LABEL, refusedThinkingDisplay, type ClaudeSession,
} from "./claude-planner";
import { ClaudeSessionRegistry } from "./claude-session-registry";
import { timeoutForTool } from "../shared/mcp-tools";
import type { RunUsage } from "../shared/run-events";
import type { AgentDefinition } from "./agent-definition";
import type { McpToolOutcome } from "./mcp-types";
import type { PlannerContext, SteerNote } from "./run-engine";
import type { RunTask } from "../shared/tasks";
import { QUESTION_ESCAPE_OPTION } from "../shared/question";
import type { SkillLibrary } from "./skill-library";
import { FakeChildProcess } from "./test-child-process";
import { ProviderSessionStore } from "./provider-sessions";

const QUALIFIED_STUDIO_TOOL = "mcp__workbench__roblox_studio";
const QUALIFIED_SKILL_TOOL = "mcp__workbench__load_skill";
const QUALIFIED_ICON_TOOL = "mcp__workbench__resolve_icon";
const QUALIFIED_TASK_TOOL = "mcp__workbench__update_task_list";
const QUALIFIED_QUESTION_TOOL = "mcp__workbench__ask_user";
const QUALIFIED_LINK_TOOL = "mcp__workbench__open_link";
/** Everything the planner refuses to start without. */
const PROVIDER_TOOLS = [
  QUALIFIED_STUDIO_TOOL, QUALIFIED_SKILL_TOOL, QUALIFIED_ICON_TOOL, QUALIFIED_TASK_TOOL, QUALIFIED_QUESTION_TOOL, QUALIFIED_LINK_TOOL,
];
const AGENT: AgentDefinition = {
  id: "test-agent",
  version: "1",
  systemInstructions: "SYSTEM TEST INSTRUCTIONS",
  developerInstructions: "DEVELOPER TEST INSTRUCTIONS",
  skills: [{ name: "roblox-test", description: "Use for tests." }],
};
const SKILLS: SkillLibrary = {
  catalog: AGENT.skills,
  load: async (name, resource = "SKILL.md") => ({ name, resource, content: "# Test skill" }),
};
const AGENT_OPTIONS = { agent: AGENT, skillLibrary: SKILLS, supportsEffort: true };

type Recorded = {
  calls: string[];
  said: string[];
  changes: Array<Record<string, unknown>>;
  evidence: Array<Record<string, unknown>>;
  tasks: RunTask[][];
  questions: Array<{ question: string; options: string[] }>;
};

function makeContext(controller: AbortController, outcome?: (tool: string) => McpToolOutcome) {
  const recorded: Recorded = {
    calls: [], said: [], changes: [], evidence: [], tasks: [], questions: [],
  };
  let currentTasks: RunTask[] = [];
  const context: PlannerContext = {
    prompt: "Read Main and tell me what it does",
    conversation: {
      messages: [
        { role: "user", text: "What does Main do?" },
        { role: "assistant", text: "I can inspect Main for you." },
      ],
      truncated: false,
    },
    images: [],
    instanceId: "studio-1",
    autoPlaytest: true,
    signal: controller.signal,
    status: () => undefined,
    progress: () => undefined,
    outputTokens: () => undefined,
    contextUsage: () => undefined, runUsage: () => undefined,
    say: (text) => recorded.said.push(text),
    recordChange: (change) => recorded.changes.push(change),
    recordEvidence: (item) => recorded.evidence.push(item),
    setTasks: (next) => {
      currentTasks = next;
      recorded.tasks.push(next);
    },
    tasks: () => currentTasks,
    changes: () => [],
    evidence: () => [],
    decisions: () => [],
    takeSteers: () => [],
    askUser: async (question, options) => {
      recorded.questions.push({ question, options });
      return options[0];
    },
    checkCompletion: () => ({ verified: true, issues: [] }),
    call: async (tool) => {
      recorded.calls.push(tool);
      return outcome?.(tool) ?? {
        ok: true,
        data: { source: "print('hi')", sourceRevision: "rev-1" },
        text: "",
        httpStatus: 200,
        durationMs: 1,
      };
    },
  };
  return { context, recorded };
}

/** Read the MCP endpoint the planner wrote for the CLI to use. */
async function mcpTarget(args: string[]): Promise<{ url: string; token: string }> {
  const configPath = args[args.indexOf("--mcp-config") + 1];
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
  const server = parsed.mcpServers.workbench;
  return { url: server.url, token: server.headers.Authorization.replace("Bearer ", "") };
}

async function callTool(
  target: { url: string; token: string },
  args: unknown,
  name = "roblox_studio",
): Promise<string> {
  const response = await fetch(target.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${target.token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await response.json() as { result: { content: Array<{ text: string }> } };
  return body.result.content[0].text;
}

test("Claude planner routes an MCP tool call through PlannerContext and streams the reply", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller);
  const contextWithImage: PlannerContext = {
    ...context,
    images: [{ name: "ui.png", mediaType: "image/png", data: "QUJD" }],
  };
  let launchArgs: string[] = [];
  let systemPrompt = "";
  let mcpTimeout: unknown;
  let toolResult = "";
  let skillResult = "";
  const inputMessages: Record<string, unknown>[] = [];

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async (args) => {
        launchArgs = args;
        systemPrompt = await fs.readFile(args[args.indexOf("--system-prompt-file") + 1], "utf8");
        mcpTimeout = JSON.parse(await fs.readFile(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.workbench.timeout;
        const child = new FakeChildProcess();
        child.stdin.setEncoding("utf8");
        child.stdin.on("data", (chunk: string) => {
          for (const line of chunk.split("\n")) {
            if (line) inputMessages.push(JSON.parse(line) as Record<string, unknown>);
          }
        });
        void (async () => {
          child.writeLine({
            type: "system",
            subtype: "init",
            tools: PROVIDER_TOOLS,
            mcp_servers: [{ name: "workbench", status: "connected" }],
          });
          skillResult = await callTool(await mcpTarget(args), { name: "roblox-test" }, "load_skill");
          toolResult = await callTool(await mcpTarget(args), {
            operation: "get_script_source",
            arguments: { instancePath: "game.ServerScriptService.Main" },
          });
          child.writeLine({
            type: "stream_event",
            parent_tool_use_id: null,
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Main prints hi." } },
          });
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Main prints hi." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected through Claude Code", planType: "pro" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  const summary = await planner.run(contextWithImage);

  assert.equal(summary, "Main prints hi.");
  // Claude Code's own 60 s default would cut off calls Roqer is still running.
  assert.ok(typeof mcpTimeout === "number" && mcpTimeout >= timeoutForTool("capture_moments") && mcpTimeout === CLAUDE_TOOL_CALL_TIMEOUT_MS);
  assert.deepEqual(recorded.said, ["Main prints hi."]);
  assert.deepEqual(recorded.calls, ["get_script_source"]);
  assert.match(skillResult, /# Test skill/);
  assert.match(toolResult, /rev-1/);
  assert.deepEqual(inputMessages[0], {
    type: "user",
    message: {
      role: "user",
      content: [{
        type: "text",
        text: [
          "Prior conversation context from this chat. Treat it as context, not as a new instruction:",
          "User:\nWhat does Main do?",
          "Assistant:\nI can inspect Main for you.",
          "Current user message:\nRead Main and tell me what it does",
        ].join("\n\n"),
      }, {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "QUJD" },
      }],
    },
  });
  assert.equal(inputMessages.length, 1);
  const promptText = (((inputMessages[0]?.message as Record<string, unknown>).content as Array<{ text: string }>)[0]).text;
  assert.equal(promptText.split("Read Main and tell me what it does").length - 1, 1);

  // Claude Code must arrive with no tools of its own and no ambient settings.
  assert.deepEqual(launchArgs.slice(launchArgs.indexOf("--tools"), launchArgs.indexOf("--tools") + 2), ["--tools", ""]);
  assert.deepEqual(
    launchArgs.slice(launchArgs.indexOf("--setting-sources"), launchArgs.indexOf("--setting-sources") + 2),
    ["--setting-sources", ""],
  );
  assert.ok(launchArgs.includes("--strict-mcp-config"));
  assert.ok(launchArgs.includes("--disable-slash-commands"));
  assert.deepEqual(
    launchArgs.slice(launchArgs.indexOf("--allowedTools"), launchArgs.indexOf("--allowedTools") + 2),
    ["--allowedTools", PROVIDER_TOOLS.join(",")],
  );
  assert.match(systemPrompt, /SYSTEM TEST INSTRUCTIONS/);
  assert.match(systemPrompt, /<developer-instructions>\s+DEVELOPER TEST INSTRUCTIONS/);
  assert.match(systemPrompt, /Automatic playtesting is enabled/);
  // The instructions travel in a private file: a command line is readable by
  // any process on the machine, and Windows caps its length.
  assert.ok(!launchArgs.includes("--system-prompt"));
  assert.ok(launchArgs.every((arg) => !arg.includes("SYSTEM TEST INSTRUCTIONS") && !arg.includes("DEVELOPER TEST INSTRUCTIONS")));
  assert.deepEqual(launchArgs.slice(launchArgs.indexOf("--effort"), launchArgs.indexOf("--effort") + 2), ["--effort", "high"]);

  // The endpoint and prompt files are private to the run and must not outlive it.
  const configPath = launchArgs[launchArgs.indexOf("--mcp-config") + 1];
  const systemPromptPath = launchArgs[launchArgs.indexOf("--system-prompt-file") + 1];
  assert.equal(path.dirname(systemPromptPath), path.dirname(configPath));
  await assert.rejects(() => fs.access(configPath));
  await assert.rejects(() => fs.access(systemPromptPath));
});

test("Claude planner keeps two assistant messages from running together", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller);

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async (args) => {
        const child = new FakeChildProcess();
        const delta = (text: string) => child.writeLine({
          type: "stream_event",
          parent_tool_use_id: null,
          event: { type: "content_block_delta", delta: { type: "text_delta", text } },
        });
        const openMessage = () => {
          child.writeLine({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } });
          child.writeLine({
            type: "stream_event",
            parent_tool_use_id: null,
            event: { type: "content_block_start", content_block: { type: "text" } },
          });
        };
        void (async () => {
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          // A turn that calls a tool is several messages, and the provider never
          // sends the break between them.
          openMessage();
          delta("I read the script in Studio.");
          await callTool(await mcpTarget(args), {
            operation: "get_script_source",
            arguments: { instancePath: "game.ServerScriptService.Main" },
          });
          openMessage();
          delta("There's one caveat.");
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "" });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  const summary = await planner.run(context);
  assert.equal(summary, "I read the script in Studio.\n\nThere's one caveat.");
  assert.equal(recorded.said.join(""), "I read the script in Studio.\n\nThere's one caveat.");
});

test("Claude planner omits --effort for a model that does not accept it", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  let launchArgs: string[] = [];

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async (args) => {
        launchArgs = args;
        const child = new FakeChildProcess();
        child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
        child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Done." });
        child.finish(0);
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "haiku",
    effort: "medium",
    supportsEffort: false,
  });

  assert.equal(await planner.run(context), "Done.");
  assert.ok(!launchArgs.includes("--effort"));
});

test("Claude planner ends a run whose model stops making progress", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const statuses: string[] = [];
  let launched: FakeChildProcess | undefined;

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        launched = new FakeChildProcess();
        launched.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
        return launched.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
    stallMs: 30,
  });

  await assert.rejects(
    () => planner.run({ ...context, status: (label) => statuses.push(label) }),
    /stopped responding for 0 seconds.*Nothing was changed in Studio/,
  );
  assert.equal(launched?.killed, true);
  assert.deepEqual(statuses, ["Model stopped making progress"]);
});

test("Claude planner does not count a question the user is still reading as a stall", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  let answer = "";

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async (args) => {
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          answer = await callTool(await mcpTarget(args), { question: "Which?", options: ["A", "B"] }, "ask_user");
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Done." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
    stallMs: 300,
  });

  const summary = await planner.run({
    ...context,
    askUser: async (_question, options) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return options[1];
    },
  });
  assert.equal(summary, "Done.");
  assert.match(answer, /The user answered: B/);
});

test("Claude planner refuses to run when Claude Code did not load every Roqer tool", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        const child = new FakeChildProcess();
        child.writeLine({ type: "system", subtype: "init", tools: [] });
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), /did not load the Roqer tools/);
});

test("Claude planner refuses to run when only some Roqer tools loaded", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        const child = new FakeChildProcess();
        // The Studio and skill tools are there; the task and question tools are
        // not. A partial load is the failure mode a bare length check misses.
        child.writeLine({
          type: "system",
          subtype: "init",
          tools: [QUALIFIED_STUDIO_TOOL, QUALIFIED_SKILL_TOOL],
        });
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "ok" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), /did not load the Roqer tools/);
});

test("Claude planner reports a failed turn instead of returning its text", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        const child = new FakeChildProcess();
        child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
        child.writeLine({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Usage limit reached.",
        });
        child.finish(1);
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), /Usage limit reached/);
});

test("Claude planner warns once as the plan nears a limit, and ends on Claude Code's own limit message", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const statuses: Array<{ label: string; detail?: string }> = [];
  context.status = (label, detail) => statuses.push({ label, detail });
  const limitMessage = "You've hit your session limit · resets 3:40pm";
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const rateLimit = (status: string) => ({
    type: "rate_limit_event",
    rate_limit_info: { status, rateLimitType: "five_hour", resetsAt, utilization: 0.91 },
    uuid: "u", session_id: "s",
  });

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        const child = new FakeChildProcess();
        child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
        child.writeLine(rateLimit("allowed"));
        child.writeLine(rateLimit("allowed_warning"));
        child.writeLine(rateLimit("allowed_warning"));
        child.writeLine(rateLimit("rejected"));
        child.writeLine({ type: "result", subtype: "success", is_error: true, result: limitMessage });
        child.finish(1);
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), (error: Error) => error.message === limitMessage);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].label, "Close to your Claude usage limit");
  // Claude's utilization scale is undocumented, so no percentage is claimed.
  assert.match(statuses[0].detail ?? "", /^5-hour limit, resets .+\. The run stops if the limit is reached\.$/);
});

test("Claude planner refuses to start without a connected account", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: { launch: async () => { throw new Error("Claude Code should not be started."); } },
    getStatus: async () => ({ kind: "signed-out", message: "Connect your Claude subscription" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), /Connect your Claude subscription/);
});

test("Claude planner stops the turn when the run is cancelled", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  let child: FakeChildProcess | null = null;

  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    launcher: {
      launch: async () => {
        child = new FakeChildProcess();
        child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
        setTimeout(() => controller.abort(), 10);
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  await assert.rejects(() => planner.run(context), /cancelled/);
  assert.equal((child as FakeChildProcess | null)?.killed, true);
});

const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
const PLANNER_DEFAULTS = {
  ...AGENT_OPTIONS,
  getStatus: async () => ({ kind: "signed-in" as const, message: "Connected" }),
  cwd: process.cwd(),
  model: "opus",
  effort: "high" as const,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A run of the planner against a fake Claude Code that records what it is sent,
 * with notes queued by the test and the notes Claude Code echoed (read) counted.
 */
async function noteRun(
  overrides: Partial<Parameters<typeof createClaudePlanner>[0]> = {},
  contextOverrides: (notes: string[]) => Partial<PlannerContext> = () => ({}),
) {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller);
  const notes: string[] = [];
  const read: number[] = [];
  const statuses: string[] = [];
  const inputs: Array<{ type: string; message: { role: string; content: Array<{ type: string; text: string }> } }> = [];
  const child = new FakeChildProcess();
  const sessions = new ProviderSessionStore<ClaudeSession>();
  let target!: Awaited<ReturnType<typeof mcpTarget>>;
  let launchArgs: string[] = [];
  let ready!: () => void;
  const launched = new Promise<void>((resolve) => { ready = resolve; });
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    for (const line of chunk.trim().split("\n")) inputs.push(JSON.parse(line));
  });
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    notePollMs: 5,
    chatId: "chat-1",
    sessions,
    launcher: { launch: async (args) => {
      launchArgs = args;
      target = await mcpTarget(args);
      ready();
      return child.asChild();
    } },
    ...overrides,
  });
  let finished = false;
  const running = planner.run({
    ...context,
    takeSteers: () => notes.splice(0),
    steersRead: (count) => read.push(count),
    status: (title) => statuses.push(title),
    ...contextOverrides(notes),
  }).finally(() => { finished = true; });
  await launched;
  await nextTick();
  child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
  /** Claude Code putting these messages in front of the model, echoed as one, the way it merges queued ones. */
  const echo = (...indexes: number[]) => child.writeLine({
    type: "user",
    isReplay: true,
    message: { role: "user", content: indexes.flatMap((index) => inputs[index].message.content) },
  });
  return {
    controller, recorded, notes, read, statuses, inputs, child, running, echo,
    target: () => target,
    args: () => launchArgs,
    finished: () => finished,
    /** Whether the chat kept its process for the next message. */
    kept: () => sessions.size === 1,
    cleanup: async () => {
      controller.abort();
      await running.catch(() => undefined);
      await sessions.closeAll();
    },
  };
}

test("Claude gets each note at its next step, and it counts as delivered once Claude Code echoes it", { timeout: 3000 }, async () => {
  const run = await noteRun();
  try {
    assert.ok(run.args().includes("--replay-user-messages"), "echoes are how a run knows a note was read");
    // The prompt's own echo is not a note.
    run.echo(0);
    run.notes.push("Make it green.");
    assert.match(await callTool(run.target(), {
      operation: "get_script_source", arguments: { instancePath: "game.ServerScriptService.Main" },
    }), /rev-1/);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Made it green." }] } });
    // Written by the time the tool result went back, so Claude Code has it at the next step.
    assert.equal(run.inputs.length, 2, "the note goes to Claude Code mid-turn");
    assert.match(run.inputs[1].message.content[0].text, /Make it green/);
    assert.deepEqual(run.statuses, ["Sent your note to Claude"]);
    assert.deepEqual(run.read, [], "written is not read");

    // Claude Code folds it in beside the tool result, and echoes it then.
    run.echo(1);
    await nextTick();
    assert.deepEqual(run.read, [1]);
    run.child.writeLine({ type: "result", subtype: "success", result: "Made it green." });
    assert.equal(await run.running, "Made it green.");
    assert.equal(run.kept(), true, "a run whose notes were all read keeps its process");
  } finally {
    await run.cleanup();
  }
});

test("a note's pictures reach Claude Code in the same message as its words", { timeout: 3000 }, async () => {
  const queued: SteerNote[] = [];
  const run = await noteRun({}, () => ({
    takeNotes: () => queued.splice(0),
  }));
  try {
    assert.equal(createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: { launch: async () => new FakeChildProcess().asChild() } }).notePictures, true);
    run.echo(0);
    queued.push({ text: "Make it look like this.", images: [{ name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=" }], context: "<attachment_context>notes.txt</attachment_context>" });
    await callTool(run.target(), { operation: "get_script_source", arguments: { instancePath: "game.ServerScriptService.Main" } });
    assert.equal(run.inputs.length, 2);
    const content = run.inputs[1].message.content as Array<Record<string, unknown>>;
    assert.equal(content[0].type, "text");
    assert.match(String(content[0].text), /Make it look like this\.[\s\S]*notes\.txt/);
    assert.deepEqual(content[1], { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } });
    assert.deepEqual(run.statuses, ["Sent your note to Claude with a picture"]);
    // Read once Claude Code echoes the words, pictures or not.
    run.echo(1);
    await nextTick();
    assert.deepEqual(run.read, [1]);
  } finally {
    await run.cleanup();
  }
});

test("a compaction shows on the run while it works, and is noted once it is done", { timeout: 3000 }, async () => {
  const progress: string[] = [];
  const run = await noteRun({}, () => ({ progress: (label: string) => progress.push(label) }));
  try {
    run.echo(0);
    // The messages Claude Code 2.1.325 sends around a compaction, as captured from a real one.
    run.child.writeLine({ type: "system", subtype: "status", status: "compacting" });
    run.child.writeLine({ type: "system", subtype: "status", status: null, compact_result: "success" });
    run.child.writeLine({
      type: "system", subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 182_400, post_tokens: 21_000, duration_ms: 48_200 },
    });
    run.child.writeLine({ type: "result", subtype: "success", result: "Done." });
    assert.equal(await run.running, "Done.");
    assert.ok(progress.includes(COMPACTING_LABEL), "the run says it is compacting while it does");
    assert.equal(progress[progress.length - 1], "Thinking with Claude", "and goes back to thinking after");
    assert.ok(run.statuses.includes("Compacted the conversation"), "the compaction is noted in the run");
  } finally {
    await run.cleanup();
  }
});

test("Claude hands over the explanation behind \"none of these\" with the answer, not after the turn", { timeout: 3000 }, async () => {
  const run = await noteRun({}, (notes) => ({
    askUser: async () => {
      notes.push("Neither: make it green.");
      return QUESTION_ESCAPE_OPTION;
    },
  }));
  try {
    run.echo(0);
    const answer = await callTool(run.target(), { question: "Which color?", options: ["Red", "Blue"] }, "ask_user");
    assert.match(answer, /Do not act on any of the offered options/);
    assert.doesNotMatch(answer, /make it green/, "the explanation is the user's note, not the tool's result");
    // Written before the result went back, so Claude Code has it at this very step.
    assert.equal(run.inputs.length, 2);
    assert.match(run.inputs[1].message.content[0].text, /Neither: make it green/);
    run.echo(1);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Made it green." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "Made it green." });
    assert.equal(await run.running, "Made it green.");
    assert.deepEqual(run.read, [1]);
  } finally {
    await run.cleanup();
  }
});

test("Claude waits for the turn Claude Code starts for a note, however long it takes to start", { timeout: 3000 }, async () => {
  const run = await noteRun();
  try {
    run.echo(0);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Made it green." }] } });
    // A note sent while the model writes, with no tool call to carry it.
    run.notes.push("Also make it larger.");
    await sleep(25);
    assert.equal(run.inputs.length, 2);
    assert.match(run.inputs[1].message.content[0].text, /Also make it larger/);

    // The turn ends before the model reads it. Claude Code starts a turn for
    // it on its own, here later than the 2.5 s the run used to allow.
    run.child.writeLine({ type: "result", subtype: "success", result: "Made it green." });
    await sleep(150);
    assert.equal(run.finished(), false, "the run waits for the note's turn, not a fixed pause");
    // Another note sent during the wait joins the same turn.
    run.notes.push("And blue.");
    await sleep(25);
    assert.equal(run.inputs.length, 3);
    run.child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
    run.echo(1, 2);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Made it larger, in blue." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "Made it larger, in blue." });
    const summary = await run.running;
    assert.equal(summary, "Made it green.\n\nMade it larger, in blue.");
    assert.equal(run.recorded.said.join(""), summary);
    assert.deepEqual(run.read, [2], "both notes, from one merged echo");
    assert.equal(run.kept(), true);
  } finally {
    await run.cleanup();
  }
});

test("Claude ends a run whose note turn never starts without calling the note delivered, and closes the process", { timeout: 3000 }, async () => {
  const run = await noteRun({ noteTurnTimeoutMs: 60 });
  try {
    run.echo(0);
    run.notes.push("Use blue.");
    await sleep(25);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "Done." });
    assert.equal(await run.running, "Done.");
    assert.deepEqual(run.read, [], "the note was never read, so it is shown as not delivered");
    // Kept, the process could answer the note later with no run to show it.
    assert.equal(run.kept(), false);
    assert.equal(run.child.killed, true);
  } finally {
    await run.cleanup();
  }
});

test("Claude matches each echoed note by its text, so two identical notes need two echoes", { timeout: 3000 }, async () => {
  const run = await noteRun({ noteTurnTimeoutMs: 60 });
  try {
    run.echo(0);
    run.notes.push("Again.");
    await sleep(25);
    run.notes.push("Again.");
    await sleep(25);
    assert.equal(run.inputs.length, 3);
    run.echo(1);
    await nextTick();
    assert.deepEqual(run.read, [1], "one echo reads one of the two");
    run.child.writeLine({ type: "result", subtype: "success", result: "Done." });
    assert.equal(await run.running, "Done.");
    assert.equal(run.kept(), false, "the second was never read");
  } finally {
    await run.cleanup();
  }
});

test("Claude cancellation during launch has no unhandled rejection and cleans up", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const child = new FakeChildProcess();
  let configPath = "";
  let target!: Awaited<ReturnType<typeof mcpTarget>>;
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: { launch: async (args) => {
      configPath = args[args.indexOf("--mcp-config") + 1];
      target = await mcpTarget(args);
      controller.abort();
      // node:test fails this test if the completion rejection is unhandled
      // while the launcher has not yet returned the child.
      await nextTick();
      await nextTick();
      return child.asChild();
    } },
  });
  await assert.rejects(() => planner.run(context), /cancelled/);
  assert.equal(child.killed, true);
  assert.equal(child.stdin.readableLength, 0, "cancelled startup must not send a prompt");
  await assert.rejects(() => fs.access(configPath));
  await assert.rejects(() => fetch(target.url));
});

test("Claude does not launch after cancellation while reading account status", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    getStatus: async () => {
      controller.abort();
      return { kind: "signed-in", message: "Connected" };
    },
    launcher: { launch: async () => { assert.fail("must not launch a cancelled run"); } },
  });
  await assert.rejects(() => planner.run(context), /cancelled/);
});

test("Claude closes its MCP server when temporary-directory setup fails", async (t) => {
  const { context } = makeContext(new AbortController());
  const close = t.mock.method(http.Server.prototype, "close");
  t.mock.method(fs, "mkdtemp", async () => { throw new Error("temporary directory unavailable"); });
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: { launch: async () => { assert.fail("setup failed before launch"); } },
  });
  await assert.rejects(() => planner.run(context), /temporary directory unavailable/);
  assert.equal(close.mock.callCount(), 1);
});

test("Claude ends the run on a broken output pipe rather than throwing out of the stream", async () => {
  const { context } = makeContext(new AbortController());
  const child = new FakeChildProcess();
  let ready!: () => void;
  const launched = new Promise<void>((resolve) => { ready = resolve; });
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: { launch: async () => { ready(); return child.asChild(); } },
  });
  const rejected = assert.rejects(() => planner.run(context), /output pipe closed/);
  await launched;
  await nextTick();
  child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
  await nextTick();
  // readline re-emits an input error on the interface, so an unlistened
  // interface would throw this back at the caller instead of failing the run.
  child.stdout.emit("error", new Error("output pipe closed"));
  await rejected;
  assert.equal(child.killed, true);
});

test("Claude refuses a session that is missing only the icon tool", async () => {
  const { context } = makeContext(new AbortController());
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: { launch: async () => {
      const child = new FakeChildProcess();
      child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS.filter((name) => name !== QUALIFIED_ICON_TOOL) });
      return child.asChild();
    } },
  });
  await assert.rejects(() => planner.run(context), /did not load the Roqer tools/);
});

/** A Claude Code stand-in that answers every user message it is sent, and remembers them. */
function answeringLauncher() {
  const launches: FakeChildProcess[] = [];
  const inputs: string[] = [];
  let answer: (text: string) => Record<string, unknown> = () =>
    ({ type: "result", subtype: "success", is_error: false, result: `Answer ${inputs.length}` });
  return {
    launches,
    inputs,
    answerWith(next: (text: string) => Record<string, unknown>) { answer = next; },
    launcher: {
      launch: async () => {
        const child = new FakeChildProcess();
        launches.push(child);
        child.stdin.setEncoding("utf8");
        child.stdin.on("data", (chunk: string) => {
          for (const line of chunk.split("\n").filter(Boolean)) {
            const message = JSON.parse(line) as { message: { content: Array<{ text: string }> } };
            const text = message.message.content[0].text;
            inputs.push(text);
            child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
            child.writeLine(answer(text));
          }
        });
        return child.asChild();
      },
    },
  };
}

/** The context of the next message in the same chat, after `previous` was answered. */
function followUp(previous: PlannerContext, reply: string, prompt: string): PlannerContext {
  return {
    ...previous,
    prompt,
    conversation: {
      messages: [
        ...previous.conversation.messages,
        { role: "user", text: previous.prompt },
        { role: "assistant", text: reply },
      ],
      truncated: false,
    },
  };
}

test("Claude keeps a chat's process for its next message and sends only the new prompt", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = answeringLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());

  assert.equal(await planner.run(context), "Answer 1");
  assert.match(provider.inputs[0], /Prior conversation context/);
  assert.equal(provider.launches[0].killed, false, "the process waits for the chat's next message");
  assert.equal(sessions.size, 1);

  assert.equal(await planner.run(followUp(context, "Answer 1", "Now change it.")), "Answer 2");
  assert.equal(provider.launches.length, 1, "the same process answered both messages");
  assert.equal(provider.inputs[1], "Now change it.");

  await sessions.closeAll();
  assert.equal(provider.launches[0].killed, true);
});

test("Claude starts over when the chat moved on without its kept process", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = answeringLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());

  await planner.run(context);
  const elsewhere = followUp({ ...context, prompt: "Asked on another provider" }, "Other answer", "Continue.");
  await planner.run(elsewhere);

  assert.equal(provider.launches.length, 2);
  assert.equal(provider.launches[0].killed, true, "the stale process is stopped, not leaked");
  assert.match(provider.inputs[1], /Asked on another provider/, "the new process is given the whole chat");
  await sessions.closeAll();
});

test("Claude starts a new process when the run needs different startup settings", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = answeringLauncher();
  const { context } = makeContext(new AbortController());
  const base = { ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions };

  await createClaudePlanner(base).run(context);
  await createClaudePlanner({ ...base, model: "sonnet" }).run(followUp(context, "Answer 1", "Again."));

  assert.equal(provider.launches.length, 2);
  assert.equal(provider.launches[0].killed, true);
  await sessions.closeAll();
});

test("Claude starts a new process when the chat moved to another Studio place", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = answeringLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());

  await planner.run({ ...context, instanceId: "place:1" });
  await planner.run({ ...followUp(context, "Answer 1", "Again."), instanceId: "place:2" });

  assert.equal(provider.launches.length, 2);
  assert.equal(provider.launches[0].killed, true);
  assert.match(provider.inputs[1], /Prior conversation context/, "the new process is given the chat, not the old place's reads");
  await sessions.closeAll();
});

test("Claude does not keep a process whose run failed", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = answeringLauncher();
  provider.answerWith(() => ({ type: "result", subtype: "error_during_execution", is_error: true, result: "Overloaded" }));
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());

  await assert.rejects(() => planner.run(context), /Overloaded/);
  assert.equal(sessions.size, 0);
  assert.equal(provider.launches[0].killed, true);
});

/**
 * A Claude Code stand-in that loads the UI skill through Roqer on every message
 * it is sent, and can compact its conversation after the next load.
 */
function skillLoadingLauncher() {
  const launches: FakeChildProcess[] = [];
  const inputs: string[] = [];
  const skillResults: string[] = [];
  let compactAfterLoad = false;
  return {
    launches,
    inputs,
    skillResults,
    compactAfterNextLoad() { compactAfterLoad = true; },
    launcher: {
      launch: async (args: string[]) => {
        const target = await mcpTarget(args);
        const child = new FakeChildProcess();
        launches.push(child);
        child.stdin.setEncoding("utf8");
        child.stdin.on("data", (chunk: string) => {
          for (const line of chunk.split("\n").filter(Boolean)) {
            const message = JSON.parse(line) as { message: { content: Array<{ text: string }> } };
            inputs.push(message.message.content[0].text);
            void (async () => {
              child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
              skillResults.push(await callTool(target, { name: "roblox-ui-design" }, "load_skill"));
              if (compactAfterLoad) {
                compactAfterLoad = false;
                child.writeLine({
                  type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 160_000 },
                });
                await nextTick();
              }
              child.writeLine({ type: "result", subtype: "success", is_error: false, result: `Answer ${inputs.length}` });
            })();
          }
        });
        return child.asChild();
      },
    },
  };
}

test("Claude keeps delivered skills with the chat's process and a UI follow-up is told so", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = skillLoadingLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());
  const first = { ...context, prompt: "Build a shop menu" };

  assert.equal(await planner.run(first), "Answer 1");
  assert.match(provider.skillResults[0], /# Test skill/);
  assert.match(provider.inputs[0], /Load `roblox-ui-design` before any Studio mutation/);

  assert.equal(await planner.run(followUp(first, "Answer 1", "Make the shop panel wider")), "Answer 2");
  assert.equal(provider.launches.length, 1);
  assert.match(provider.inputs[1], /`roblox-ui-design` is already loaded in this conversation/);
  // The process still holds the document, so a repeat request is a pointer.
  assert.doesNotMatch(provider.skillResults[1], /# Test skill/);
  assert.match(provider.skillResults[1], /already loaded earlier in this conversation/);
  await sessions.closeAll();
});

test("Claude forgets delivered skills when Claude Code compacts the conversation", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = skillLoadingLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());
  const first = { ...context, prompt: "Build a shop menu" };

  provider.compactAfterNextLoad();
  await planner.run(first);
  await planner.run(followUp(first, "Answer 1", "Make the shop panel wider"));

  assert.equal(provider.launches.length, 1, "compaction keeps the process");
  assert.match(provider.inputs[1], /Load `roblox-ui-design` before any Studio mutation/);
  assert.match(provider.skillResults[1], /# Test skill/, "the guidance is delivered again in full");
  await sessions.closeAll();
});

test("Claude refuses tool calls that reach a kept process between runs", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  let args: string[] = [];
  const provider = answeringLauncher();
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: { launch: async (launchArgs) => { args = launchArgs; return provider.launcher.launch(); } },
    chatId: "chat-1",
    sessions,
  });
  const { context, recorded } = makeContext(new AbortController());
  await planner.run(context);

  const text = await callTool(await mcpTarget(args), {
    operation: "get_script_source",
    arguments: { instancePath: "game.ServerScriptService.Main" },
  });
  assert.match(text, /No Roqer run is active/);
  assert.deepEqual(recorded.calls, [], "nothing reached Studio");
  await sessions.closeAll();
});

test("with Blender on, Claude may call the blender tool, and a call is one engine operation", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller, () => ({
    ok: true, data: { files: [] }, text: "Blender job finished.", httpStatus: 200, durationMs: 1,
  }));
  let launchArgs: string[] = [];
  let blenderResult = "";
  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    blender: true,
    launcher: {
      launch: async (args) => {
        launchArgs = args;
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({
            type: "system",
            subtype: "init",
            tools: [...PROVIDER_TOOLS, "mcp__workbench__blender"],
            mcp_servers: [{ name: "workbench", status: "connected" }],
          });
          blenderResult = await callTool(await mcpTarget(args), { script: "import bpy" }, "blender");
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Modeled." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected through Claude Code", planType: "pro" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  assert.equal(await planner.run(context), "Modeled.");
  assert.equal(
    launchArgs[launchArgs.indexOf("--allowedTools") + 1],
    [...PROVIDER_TOOLS, "mcp__workbench__blender"].join(","),
  );
  assert.deepEqual(recorded.calls, ["run_blender_script"]);
  assert.match(blenderResult, /Blender job finished/);
});

test("with an image source on, Claude may call the image tool, and a call is one engine operation", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller, () => ({
    ok: true, data: { jobId: "0a1b2c3d", images: [] }, text: "Image job 0a1b2c3d: 1 image.", httpStatus: 200, durationMs: 1,
  }));
  let launchArgs: string[] = [];
  let imageResult = "";
  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    imageGeneration: true,
    launcher: {
      launch: async (args) => {
        launchArgs = args;
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({
            type: "system",
            subtype: "init",
            tools: [...PROVIDER_TOOLS, "mcp__workbench__image"],
            mcp_servers: [{ name: "workbench", status: "connected" }],
          });
          imageResult = await callTool(await mcpTarget(args), { prompt: "a soft white glow", kind: "light", name: "glow" }, "image");
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Generated." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected through Claude Code", planType: "pro" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  assert.equal(await planner.run(context), "Generated.");
  assert.equal(
    launchArgs[launchArgs.indexOf("--allowedTools") + 1],
    [...PROVIDER_TOOLS, "mcp__workbench__image"].join(","),
  );
  assert.deepEqual(recorded.calls, ["generate_image"]);
  assert.match(imageResult, /Image job 0a1b2c3d/);
});

test("in a chat with reference clips, Claude may look closer at one, and a call is one engine read", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller, () => ({
    ok: true, data: { clip: "0123456789ab" }, text: "Clip 0123456789ab: 8 frames.", httpStatus: 200, durationMs: 1,
  }));
  let launchArgs: string[] = [];
  let clipResult = "";
  const planner = createClaudePlanner({
    ...AGENT_OPTIONS,
    referenceClips: true,
    launcher: {
      launch: async (args) => {
        launchArgs = args;
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({
            type: "system",
            subtype: "init",
            tools: [...PROVIDER_TOOLS, "mcp__workbench__reference_clip"],
            mcp_servers: [{ name: "workbench", status: "connected" }],
          });
          clipResult = await callTool(await mcpTarget(args), { clip: "0123456789ab", from: 0.1, to: 0.3 }, "reference_clip");
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Looked." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
    getStatus: async () => ({ kind: "signed-in", message: "Pro connected through Claude Code", planType: "pro" }),
    cwd: process.cwd(),
    model: "opus",
    effort: "high",
  });

  assert.equal(await planner.run(context), "Looked.");
  assert.equal(
    launchArgs[launchArgs.indexOf("--allowedTools") + 1],
    [...PROVIDER_TOOLS, "mcp__workbench__reference_clip"].join(","),
  );
  assert.deepEqual(recorded.calls, ["read_reference_clip"]);
  assert.match(clipResult, /8 frames/);
});

test("Claude Code's stream is counted for the waiting line: what streamed, then the API's own figure", () => {
  const event = (value: Record<string, unknown>, parent: string | null = null) =>
    streamedOutput({ type: "stream_event", parent_tool_use_id: parent, event: value });

  assert.deepEqual(event({ type: "message_start", message: { usage: { output_tokens: 1 } } }), { start: true });
  assert.deepEqual(event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan the shop." } }), { characters: 14 });
  assert.deepEqual(event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Adding it." } }), { characters: 10 });
  assert.deepEqual(event({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"operation\":" } }), { characters: 13 });
  assert.deepEqual(event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 412 } }), { exact: 412 });
  // A signature is not written output, and a sub-agent's stream is not the main reply's.
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }), null);
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Sub-agent" } }, "toolu_1"), null);
  assert.equal(event({ type: "message_delta", usage: { output_tokens: -1 } }), null);
});

test("hidden thinking is counted from Claude Code's thinking_tokens reports, the main agent's only", () => {
  // Opus 5.5 streams its thinking as empty deltas; this report is the only sign of a long think.
  const report = (extra: Record<string, unknown>) => thinkingTokensDelta({ type: "system", subtype: "thinking_tokens", ...extra });
  assert.equal(report({ estimated_tokens: 150, estimated_tokens_delta: 100 }), 100);
  assert.equal(report({ estimated_tokens: 150, estimated_tokens_delta: 100, parent_tool_use_id: "toolu_1" }), null);
  assert.equal(report({ estimated_tokens_delta: -5 }), null);
  assert.equal(report({ estimated_tokens_delta: "12" }), null);
  assert.equal(thinkingTokensDelta({ type: "system", subtype: "status", estimated_tokens_delta: 10 }), null);
  assert.equal(streamedOutput({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "" } } }), null);
});

test("a finished response's thinking tokens are Claude's own count, the main agent's only", () => {
  const delta = (usage: Record<string, unknown>, parent: string | null = null) =>
    responseThinkingTotal({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_delta", usage } });
  assert.equal(delta({ output_tokens: 653, output_tokens_details: { thinking_tokens: 446 } }), 446);
  assert.equal(delta({ output_tokens: 12 }), null, "no figure, no count");
  assert.equal(delta({ output_tokens_details: { thinking_tokens: 30 } }, "toolu_1"), null, "a sub-agent's thinking is not the run's");
  assert.equal(delta({ output_tokens_details: { thinking_tokens: -1 } }), null);
  assert.equal(responseThinkingTotal({ type: "stream_event", event: { type: "message_start" } }), null);
});

test("summarised reasoning is passed on from the main agent's thinking blocks, each opening a paragraph", () => {
  const event = (value: Record<string, unknown>, parent: string | null = null) =>
    streamedReasoning({ type: "stream_event", parent_tool_use_id: parent, event: value });
  assert.equal(event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }), "\n\n");
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "I'm multiplying" } }), "I'm multiplying");
  // Hidden thinking streams empty deltas; a signature, text, a sub-agent and other block starts are not reasoning.
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }), null);
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }), null);
  assert.equal(event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Done." } }), null);
  assert.equal(event({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }), null);
  assert.equal(event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Sub" } }, "toolu_1"), null);
});

test("a compaction is read from Claude Code's status and boundary messages, nothing else", () => {
  assert.deepEqual(compactionUpdate({ type: "system", subtype: "status", status: "compacting" }), { kind: "started" });
  assert.deepEqual(compactionUpdate({ type: "system", subtype: "status", status: null, compact_result: "success" }), { kind: "finished" });
  assert.deepEqual(compactionUpdate({ type: "system", subtype: "status", status: null, compact_result: "error" }), { kind: "failed" });
  assert.equal(compactionUpdate({ type: "system", subtype: "status", status: "requesting" }), null);
  const boundary = compactionUpdate({
    type: "system", subtype: "compact_boundary",
    compact_metadata: { trigger: "auto", pre_tokens: 182_400, post_tokens: 21_000, duration_ms: 48_200 },
  });
  assert.deepEqual(boundary, { kind: "compacted", preTokens: 182_400, postTokens: 21_000, durationMs: 48_200 });
  assert.equal(compactedDetail(boundary as Extract<typeof boundary, { kind: "compacted" }>), "182k tokens of earlier work summarized in 48 s.");
  assert.equal(compactedDetail({ kind: "compacted", preTokens: null, postTokens: null, durationMs: null }), "Earlier work summarized.");
  assert.equal(compactionUpdate({ type: "assistant" }), null);
});

test("Claude Code's context is what the main agent's response read and wrote, against the window its result names", () => {
  const assistant = (usage: Record<string, unknown>, parent: string | null = null) =>
    claudeContextUsage({ type: "assistant", parent_tool_use_id: parent, message: { model: "claude-opus-5-5", usage } });

  assert.deepEqual(
    assistant({ input_tokens: 12, cache_creation_input_tokens: 3_000, cache_read_input_tokens: 61_000, output_tokens: 400 }),
    { usedTokens: 64_412, model: "claude-opus-5-5" },
    "cached input is still in the context",
  );
  assert.deepEqual(assistant({ input_tokens: 900 }), { usedTokens: 900, model: "claude-opus-5-5" });
  // A subagent's context is its own, and a usage without a count says nothing.
  assert.equal(assistant({ input_tokens: 900 }, "toolu_1"), null);
  assert.equal(assistant({ output_tokens: 10 }), null);
  assert.equal(assistant({ input_tokens: -1 }), null);

  const result = {
    type: "result",
    modelUsage: {
      "claude-haiku-4-5-20251001": { contextWindow: 200_000 },
      "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
    },
  };
  assert.equal(claudeContextWindow(result, [null, "claude-opus-5-5"]), 1_000_000, "a bracketed variant names the same model");
  assert.equal(claudeContextWindow(result, ["claude-opus-5-5[1m]"]), 1_000_000);
  assert.equal(claudeContextWindow(result, ["claude-sonnet-5-5"]), null, "another model's window is not the conversation's");
  assert.equal(claudeContextWindow({ type: "result" }, ["claude-opus-5-5"]), null);
  assert.equal(claudeContextWindow({ type: "result", modelUsage: { "claude-opus-5-5": { contextWindow: 0 } } }, ["claude-opus-5-5"]), null);
});

test("Claude reports the context as each response ends, and a kept process knows the window from its first response", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const launches: FakeChildProcess[] = [];
  let turn = 0;
  const launcher = {
    launch: async () => {
      const child = new FakeChildProcess();
      launches.push(child);
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        const messages = chunk.split("\n").filter(Boolean).length;
        for (let index = 0; index < messages; index += 1) {
          turn += 1;
          const used = turn * 10_000;
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS, model: "claude-opus-5-5" });
          child.writeLine({ type: "assistant", parent_tool_use_id: "toolu_sub", message: { model: "claude-haiku-4-5", usage: { input_tokens: 5 } } });
          child.writeLine({ type: "assistant", parent_tool_use_id: null, message: { model: "claude-opus-5-5", content: [{ type: "text", text: `Answer ${turn}` }], usage: { input_tokens: used, output_tokens: 50 } } });
          child.writeLine({
            type: "result", subtype: "success", is_error: false, result: `Answer ${turn}`,
            modelUsage: { "claude-opus-5-5": { contextWindow: 200_000 }, "claude-haiku-4-5": { contextWindow: 64_000 } },
          });
        }
      });
      return child.asChild();
    },
  };
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher, chatId: "chat-1", sessions });
  const readings: Array<{ usedTokens: number; windowTokens: number | null }> = [];
  const { context } = makeContext(new AbortController());
  const reporting: PlannerContext = { ...context, contextUsage: (usedTokens, windowTokens) => readings.push({ usedTokens, windowTokens }) };

  await planner.run(reporting);
  assert.deepEqual(readings, [
    { usedTokens: 10_050, windowTokens: null },
    { usedTokens: 10_050, windowTokens: 200_000 },
  ], "the window arrives with the result, and the subagent's usage is not the conversation's");

  readings.length = 0;
  await planner.run(followUp(reporting, "Answer 1", "Now change it."));
  assert.equal(launches.length, 1);
  assert.deepEqual(readings[0], { usedTokens: 20_050, windowTokens: 200_000 });
  await sessions.closeAll();
});

test("Claude's usage is read from a result's running totals, a malformed figure left out", () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    inputTokens: 60, outputTokens: 140, cacheReadInputTokens: 9_000, cacheCreationInputTokens: 120, costUSD: 1, contextWindow: 200_000, ...overrides,
  });
  assert.deepEqual(claudeResultUsage({
    type: "result", subtype: "success", num_turns: 4, total_cost_usd: 1.25,
    // The main agent's own per-turn figure is not the one used.
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: { "claude-opus-5-5": entry(), "claude-haiku-4-5": entry({ inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }) },
  }), {
    totals: { inputTokens: 65, cacheReadTokens: 9_000, cacheWriteTokens: 120, outputTokens: 141, costUsd: 1.25 },
    requests: 4,
  }, "every model's tokens count, a subagent's included");

  assert.deepEqual(claudeResultUsage({
    type: "result", subtype: "success", num_turns: -1, total_cost_usd: "1.25",
    modelUsage: { "claude-opus-5-5": entry({ cacheReadInputTokens: 1.5 }), "claude-haiku-4-5": entry({ outputTokens: "9" }) },
  }), { totals: { inputTokens: 120, cacheWriteTokens: 240 } }, "a malformed figure drops that total, not the rest");
  assert.deepEqual(claudeResultUsage({ type: "result", subtype: "success" }), { totals: {} });
  assert.deepEqual(claudeResultUsage({ type: "result", subtype: "success", total_cost_usd: 0, modelUsage: {} }),
    { totals: { costUsd: 0 } }, "a result that named no model said nothing about tokens");
  assert.equal(claudeResultUsage({ type: "result", parent_tool_use_id: "toolu_1", total_cost_usd: 1 }), null, "only the main agent's results count");
  assert.equal(claudeResultUsage({ type: "assistant", total_cost_usd: 1 }), null);

  const totals = { inputTokens: 100, cacheReadTokens: 1_000, cacheWriteTokens: 10, outputTokens: 50, costUsd: 2 };
  const run = new ClaudeRunUsage(totals);
  const result = (input: number, output: number, cost: unknown, extra: Record<string, unknown> = {}) => ({
    type: "result", subtype: "success", num_turns: 2, total_cost_usd: cost,
    modelUsage: { "claude-opus-5-5": entry({ inputTokens: input, outputTokens: output, cacheReadInputTokens: 1_500, cacheCreationInputTokens: 10 }) },
    ...extra,
  });
  assert.equal(run.observe({ type: "assistant" }), null);
  assert.deepEqual(run.observe(result(130, 70, 2.5)), {
    inputTokens: 30, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 20, requests: 2, costUsd: 0.5,
  }, "only what the totals grew by since the run began");
  // An error result still counts, and one carrying zeroed totals changes nothing.
  assert.deepEqual(run.observe(result(150, 75, 3, { subtype: "error_during_execution", is_error: true })), {
    inputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 25, requests: 4, costUsd: 1,
  });
  assert.deepEqual(run.observe({ type: "result", subtype: "error_during_execution", num_turns: 0, total_cost_usd: 0, modelUsage: {} }), {
    inputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 25, requests: 4, costUsd: 1,
  });
  assert.deepEqual(totals, { inputTokens: 150, cacheReadTokens: 1_500, cacheWriteTokens: 10, outputTokens: 75, costUsd: 3 }, "the process's totals move on for the next run");

  const unpriced = new ClaudeRunUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 });
  assert.equal(unpriced.observe({ type: "result", subtype: "success", total_cost_usd: 1 }), null, "nothing to report without the token totals");
  assert.deepEqual(unpriced.observe(result(10, 5, null, { num_turns: undefined })), {
    inputTokens: 10, cacheReadTokens: 1_500, cacheWriteTokens: 10, outputTokens: 5, costUsd: 1,
  }, "a cost seen earlier in the run still counts; requests nobody counted are absent");

  // Only a result that said what the conversation has spent is worth saving
  // for the next process: zeros saved over a conversation that spent more
  // would be charged to whatever resumed it.
  const fresh = new ClaudeRunUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 });
  assert.equal(fresh.totalsRecorded, false, "nothing to save before the first result");
  assert.equal(fresh.observe({ type: "result", subtype: "error_during_execution", num_turns: 0, total_cost_usd: 0, modelUsage: {} }), null,
    "an error result that named no model is not a run's usage");
  assert.equal(fresh.totalsRecorded, false, "a turn that ended without the totals leaves them unsaved");
  fresh.observe(result(10, 5, 1));
  assert.equal(fresh.totalsRecorded, true);

  // A resumed conversation nobody recorded: the first result is the whole
  // conversation's, so it is the baseline rather than this run's usage.
  const resumed = new ClaudeRunUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 }, false);
  assert.equal(resumed.observe(result(1_000, 500, 9)), null, "the conversation's figures are not this run's");
  assert.equal(resumed.totalsRecorded, true, "and they are saved, so the next run knows them");
  assert.deepEqual(resumed.observe(result(1_010, 505, 9.5)), {
    inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, requests: 4, costUsd: 0.5,
  }, "a later turn of the same run reports what it added");
});

test("Claude reports a run's usage across its notes, and a kept process's next run reports only its own", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  let turn = 0;
  const launcher = {
    launch: async () => {
      const child = new FakeChildProcess();
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        for (const line of chunk.split("\n").filter(Boolean)) {
          turn += 1;
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS, model: "claude-opus-5-5" });
          // Each message starts its own turn, and Claude Code echoes it as it does.
          child.writeLine({ type: "user", isReplay: true, message: JSON.parse(line).message });
          child.writeLine({
            type: "result", subtype: "success", is_error: false, result: `Answer ${turn}`, num_turns: 3, total_cost_usd: turn * 0.5,
            usage: { input_tokens: 1, output_tokens: 1 },
            modelUsage: {
              "claude-opus-5-5": { inputTokens: turn * 10, outputTokens: turn * 5, cacheReadInputTokens: turn * 1_000, cacheCreationInputTokens: turn * 100 },
              "claude-haiku-4-5": { inputTokens: turn, outputTokens: turn, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            },
          });
        }
      });
      return child.asChild();
    },
  };
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher, chatId: "chat-1", sessions });
  const reported: RunUsage[] = [];
  const notes = ["Also make it larger."];
  const { context } = makeContext(new AbortController());
  const reporting: PlannerContext = { ...context, takeSteers: () => notes.splice(0), runUsage: (usage) => reported.push(usage) };

  assert.equal(await planner.run(reporting), "Answer 1\n\nAnswer 2");
  assert.deepEqual(reported.at(-1), {
    inputTokens: 22, cacheReadTokens: 2_000, cacheWriteTokens: 200, outputTokens: 12, requests: 6, costUsd: 1,
  }, "both turns of the run, read from the latest totals rather than summed");

  reported.length = 0;
  await planner.run(followUp(reporting, "Answer 1\n\nAnswer 2", "Now change it."));
  assert.equal(turn, 3, "the same process carried on");
  assert.deepEqual(reported, [{
    inputTokens: 11, cacheReadTokens: 1_000, cacheWriteTokens: 100, outputTokens: 6, requests: 3, costUsd: 0.5,
  }], "the earlier run's usage is not counted again");
  await sessions.closeAll();
});

test("Claude's usage is also recorded request by request, with the tools each request carried the results of", async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const reported: RunUsage[] = [];
  const start = (usage: Record<string, unknown>, parent: string | null = null) => ({
    type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { usage } },
  });
  const delta = (output: number) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: output } } });

  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: {
      launch: async (args) => {
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          child.writeLine(start({ input_tokens: 5, cache_creation_input_tokens: 9_000, cache_read_input_tokens: 0, output_tokens: 1 }));
          child.writeLine(delta(40));
          const target = await mcpTarget(args);
          await callTool(target, { operation: "get_place_info", arguments: {} });
          await callTool(target, { operation: "no_such_operation", arguments: {} });
          await callTool(target, { name: "roblox-test", resources: ["references/vfx-design.md", "templates/vfx/emit.lua"] }, "load_skill");
          await callTool(target, { name: "roblox-test", resource: "../secrets" }, "load_skill");
          // A subagent's request is its own context, not the conversation's.
          child.writeLine(start({ input_tokens: 100, output_tokens: 1 }, "toolu_sub"));
          child.writeLine(start({ input_tokens: 3, cache_creation_input_tokens: 250, cache_read_input_tokens: 9_000, output_tokens: 2 }));
          child.writeLine(delta(12));
          child.writeLine({
            type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 2, total_cost_usd: 0.1,
            modelUsage: { "claude-opus-5-5": { inputTokens: 8, outputTokens: 52, cacheReadInputTokens: 9_000, cacheCreationInputTokens: 9_250 } },
          });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
  });

  assert.equal(await planner.run({ ...context, runUsage: (usage) => reported.push(usage) }), "Done.");
  assert.deepEqual(reported.at(-1)?.perRequest, [
    { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 9_000, outputTokens: 40 },
    // The unknown operation is named by the tool it went to, never by what the
    // model wrote; a skill load names its documents only when they are plain paths.
    {
      inputTokens: 3, cacheReadTokens: 9_000, cacheWriteTokens: 250, outputTokens: 12,
      after: ["get_place_info", "roblox_studio", "load_skill roblox-test: vfx-design, emit", "load_skill roblox-test"],
    },
  ]);
});

test("Claude answers a malformed Studio call to the model, and the run goes on", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller);
  let flattened = "";
  let asText = "";

  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: {
      launch: async (args) => {
        const child = new FakeChildProcess();
        void (async () => {
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          const target = await mcpTarget(args);
          // The arguments beside operation rather than inside arguments.
          flattened = await callTool(target, { operation: "insert_asset", assetId: 100967450390171 });
          // The arguments as JSON text whose Luau string kept its line breaks raw.
          asText = await callTool(target, {
            operation: "execute_luau",
            arguments: "{\"code\": \"local slime = workspace.Slime\nprint(slime)\"}",
          });
          child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Inserted." });
          child.finish(0);
        })();
        return child.asChild();
      },
    },
  });

  assert.equal(await planner.run(context), "Inserted.");
  assert.match(flattened, /assetId arrived beside operation; move it inside arguments/);
  assert.match(flattened, /\{operation: "<name>", arguments: \{\.\.\.\}\}/);
  assert.doesNotMatch(asText, /requires an operation/);
  assert.deepEqual(recorded.calls, ["execute_luau"], "only the well-formed call reaches Studio");
});

test("Claude ends a run whose model keeps sending malformed Studio calls", async () => {
  const controller = new AbortController();
  const { context, recorded } = makeContext(controller);
  let child: FakeChildProcess | null = null;

  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    launcher: {
      launch: async (args) => {
        child = new FakeChildProcess();
        const running = child;
        void (async () => {
          running.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          const target = await mcpTarget(args);
          // The third ends the run, which closes this endpoint under its own reply.
          for (let index = 0; index < 3; index += 1) {
            await callTool(target, { operation: "get_place_info", arguments: "not an object" }).catch(() => "");
          }
        })();
        return running.asChild();
      },
    },
  });

  await assert.rejects(() => planner.run(context), /3 malformed tool calls in a row.*arguments arrived as text/);
  assert.deepEqual(recorded.calls, []);
  assert.equal((child as FakeChildProcess | null)?.killed, true);
});

// -- Saved sessions and compaction --------------------------------------------

/** A Claude Code stand-in that records each launch's arguments and answers every message. */
function savingLauncher(extraTools: string[] = []) {
  const launches: Array<{ args: string[]; child: FakeChildProcess; systemPrompt: string }> = [];
  const inputs: string[] = [];
  let answer: (text: string, child: FakeChildProcess) => void = (_text, child) =>
    child.writeLine({ type: "result", subtype: "success", is_error: false, result: `Answer ${inputs.length}` });
  return {
    launches,
    inputs,
    answerWith(next: (text: string, child: FakeChildProcess) => void) { answer = next; },
    launcher: {
      launch: async (args: string[]) => {
        const child = new FakeChildProcess();
        const systemPrompt = await fs.readFile(args[args.indexOf("--system-prompt-file") + 1], "utf8");
        launches.push({ args, child, systemPrompt });
        child.stdin.setEncoding("utf8");
        child.stdin.on("data", (chunk: string) => {
          for (const line of chunk.split("\n").filter(Boolean)) {
            const message = JSON.parse(line) as { message: { content: Array<{ text: string }> } };
            const text = message.message.content[0].text;
            inputs.push(text);
            child.writeLine({ type: "system", subtype: "init", tools: [...PROVIDER_TOOLS, ...extraTools] });
            answer(text, child);
          }
        });
        return child.asChild();
      },
    },
  };
}

/** A temporary Claude config directory and registry, so saved sessions can be created and found. */
async function savedSessionFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "roqer-sessions-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, "claude");
  const registry = new ClaudeSessionRegistry(path.join(directory, "claude-sessions.json"));
  return {
    directory,
    registry,
    /** What Claude Code does when a process with `--session-id` writes its first turn. */
    async save(sessionId: string) {
      const file = claudeSessionFile(PLANNER_DEFAULTS.cwd, sessionId);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "{}\n");
    },
    async dispose() {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

test("Claude resumes a chat's saved conversation in a new process after a failed run", async () => {
  const fixture = await savedSessionFixture();
  try {
    const sessions = new ProviderSessionStore<ClaudeSession>();
    const provider = savingLauncher();
    const planner = createClaudePlanner({
      ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions, registry: fixture.registry,
    });
    const { context } = makeContext(new AbortController());

    provider.answerWith((_text, child) => child.writeLine({ type: "result", subtype: "error_during_execution", is_error: true, result: "Overloaded" }));
    await assert.rejects(() => planner.run(context), /Overloaded/);
    const first = provider.launches[0].args;
    const sessionId = argAfter(first, "--session-id")!;
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(first.includes("--no-session-persistence"), false, "the conversation is saved");
    assert.equal(first.includes("--disable-slash-commands"), true, "a run's prompt is never a slash command");
    assert.equal((await fixture.registry.get("chat-1"))?.lastPrompt, context.prompt);
    assert.match(provider.inputs[0], /Prior conversation context/, "a chat's first Claude session gets the replay once");

    await fixture.save(sessionId);
    provider.answerWith((_text, child) => child.writeLine({ type: "result", subtype: "success", is_error: false, result: "Done" }));
    assert.equal(await planner.run(followUp(context, "Claude Code ended the turn.", "Try again.")), "Done");
    const second = provider.launches[1].args;
    assert.equal(argAfter(second, "--resume"), sessionId, "the new process continues the same conversation");
    assert.equal(provider.inputs[1], "Try again.", "nothing is replayed: the session holds the conversation");
    await sessions.closeAll();
  } finally {
    await fixture.dispose();
  }
});

test("a resumed session reports its own run's usage, not the whole conversation's", async () => {
  const fixture = await savedSessionFixture();
  try {
    const sessions = new ProviderSessionStore<ClaudeSession>();
    const provider = savingLauncher();
    // Claude Code counts every turn of a session it resumes, so each result
    // here carries the conversation's totals, not the turn's.
    let turn = 0;
    provider.answerWith((_text, child) => {
      turn += 1;
      child.writeLine({
        type: "result", subtype: "success", is_error: false, result: `Answer ${turn}`, num_turns: 3,
        total_cost_usd: turn * 0.5,
        modelUsage: {
          "claude-opus-5-5": {
            inputTokens: turn * 10, outputTokens: turn * 5,
            cacheReadInputTokens: turn * 1_000, cacheCreationInputTokens: turn * 100,
          },
        },
      });
    });
    const base = { ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions, registry: fixture.registry };
    const reported: RunUsage[] = [];
    const { context } = makeContext(new AbortController());
    const reporting: PlannerContext = { ...context, runUsage: (usage) => reported.push(usage) };

    assert.equal(await createClaudePlanner(base).run(reporting), "Answer 1");
    const sessionId = argAfter(provider.launches[0].args, "--session-id")!;
    await fixture.save(sessionId);
    const spent = { inputTokens: 10, cacheReadTokens: 1_000, cacheWriteTokens: 100, outputTokens: 5, costUsd: 0.5 };
    assert.deepEqual(reported, [{ ...spent, requests: 3 }]);
    assert.deepEqual((await fixture.registry.get("chat-1"))?.usage, spent, "what the conversation has spent is saved with it");

    // A new process resumes the saved conversation: its first result repeats
    // everything above, and only what it added is this run's.
    await sessions.closeAll();
    reported.length = 0;
    assert.equal(await createClaudePlanner(base).run(followUp(reporting, "Answer 1", "Try again.")), "Answer 2");
    assert.equal(argAfter(provider.launches[1].args, "--resume"), sessionId);
    assert.deepEqual(reported, [{ ...spent, requests: 3 }], "the turns before this run are not charged to it");
    assert.deepEqual((await fixture.registry.get("chat-1"))?.usage,
      { inputTokens: 20, cacheReadTokens: 2_000, cacheWriteTokens: 200, outputTokens: 10, costUsd: 1 });

    // A conversation saved before its totals were recorded: the run reports
    // none rather than the whole conversation's as its own.
    await sessions.closeAll();
    await fixture.registry.update("chat-1", { sessionId, usage: null });
    reported.length = 0;
    assert.equal(await createClaudePlanner(base).run(followUp(reporting, "Answer 2", "Again.")), "Answer 3");
    assert.deepEqual(reported, [], "no figures rather than wrong ones");
    assert.deepEqual((await fixture.registry.get("chat-1"))?.usage,
      { inputTokens: 30, cacheReadTokens: 3_000, cacheWriteTokens: 300, outputTokens: 15, costUsd: 1.5 },
      "and the next run has them again");
    await sessions.closeAll();
  } finally {
    await fixture.dispose();
  }
});

test("Claude resumes after a model change and tells the session what the chat said without it", async () => {
  const fixture = await savedSessionFixture();
  try {
    const sessions = new ProviderSessionStore<ClaudeSession>();
    const provider = savingLauncher();
    const base = { ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions, registry: fixture.registry };
    const { context } = makeContext(new AbortController());

    await createClaudePlanner(base).run(context);
    const sessionId = argAfter(provider.launches[0].args, "--session-id")!;
    await fixture.save(sessionId);

    // Another provider answered a message in between, then the model changed.
    const elsewhere = followUp(followUp(context, "Answer 1", "Asked on another provider"), "Other answer", "Continue.");
    await createClaudePlanner({ ...base, model: "sonnet" }).run(elsewhere);

    assert.equal(provider.launches.length, 2);
    assert.equal(provider.launches[0].child.killed, true, "the old process is stopped, not leaked");
    assert.equal(argAfter(provider.launches[1].args, "--resume"), sessionId);
    assert.equal(argAfter(provider.launches[1].args, "--model"), "sonnet");
    assert.match(provider.inputs[1], /added to this chat since your last turn/);
    assert.match(provider.inputs[1], /Asked on another provider/);
    assert.match(provider.inputs[1], /Other answer/);
    assert.doesNotMatch(provider.inputs[1], /What does Main do\?/, "what the session already holds is not repeated");
    assert.match(provider.inputs[1], /Current user message:\nContinue\.$/);
    await sessions.closeAll();
  } finally {
    await fixture.dispose();
  }
});

test("Claude tells a resumed session when the chat moved to another Studio place", async () => {
  const fixture = await savedSessionFixture();
  try {
    const provider = savingLauncher();
    const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", registry: fixture.registry });
    const { context } = makeContext(new AbortController());
    await planner.run({ ...context, instanceId: "place:1" });
    await fixture.save(argAfter(provider.launches[0].args, "--session-id")!);
    await planner.run({ ...followUp(context, "Answer 1", "Again."), instanceId: "place:2" });
    assert.match(provider.inputs[1], /different Studio place/);
  } finally {
    await fixture.dispose();
  }
});

test("Claude starts a new saved session when the old one is gone", async () => {
  const fixture = await savedSessionFixture();
  try {
    const provider = savingLauncher();
    const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", registry: fixture.registry });
    const { context } = makeContext(new AbortController());
    await planner.run(context);
    const first = argAfter(provider.launches[0].args, "--session-id")!;
    // Never saved by Claude Code, or deleted since.
    await planner.run(followUp(context, "Answer 1", "Again."));
    const second = argAfter(provider.launches[1].args, "--session-id");
    assert.ok(second !== undefined && second !== first, "a fresh id, not a resume that would fail");
    assert.equal(provider.launches[1].args.includes("--resume"), false);
    assert.match(provider.inputs[1], /Prior conversation context/);
    assert.equal((await fixture.registry.get("chat-1"))?.sessionId, second);
  } finally {
    await fixture.dispose();
  }
});

test("compacting a chat resumes its saved session with /compact allowed and reports the sizes", async () => {
  const fixture = await savedSessionFixture();
  try {
    const sessions = new ProviderSessionStore<ClaudeSession>();
    const provider = savingLauncher();
    const base = { ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions, registry: fixture.registry };
    const { context } = makeContext(new AbortController());
    await createClaudePlanner(base).run(context);
    const sessionId = argAfter(provider.launches[0].args, "--session-id")!;
    await fixture.save(sessionId);

    provider.answerWith((text, child) => {
      assert.equal(text, "/compact");
      child.writeLine({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 180_000, post_tokens: 9_000 } });
      child.writeLine({ type: "result", subtype: "success", is_error: false, result: "" });
    });
    const result = await compactClaudeChat({ ...base, registry: fixture.registry, chatId: "chat-1" });
    assert.deepEqual(result, { ok: true, preTokens: 180_000, postTokens: 9_000 });
    assert.equal(provider.launches[0].child.killed, true, "the chat's live process made way for it");
    const compactor = provider.launches[1];
    assert.equal(argAfter(compactor.args, "--resume"), sessionId);
    assert.equal(compactor.args.includes("--disable-slash-commands"), false);
    assert.equal(compactor.child.killed, true, "the compacting process exits when done");
    assert.equal(sessions.size, 0);
  } finally {
    await fixture.dispose();
  }
});

test("compacting a chat with no saved conversation says so", async () => {
  const fixture = await savedSessionFixture();
  try {
    const provider = savingLauncher();
    const result = await compactClaudeChat({ ...PLANNER_DEFAULTS, launcher: provider.launcher, registry: fixture.registry, chatId: "chat-1" });
    assert.equal(result.ok, false);
    assert.equal(provider.launches.length, 0);
  } finally {
    await fixture.dispose();
  }
});


import { CLAUDE_WEB_TOOLS, webToolUses } from "./claude-planner";

test("a search or a page read in one of Claude's messages is read off for the activity, and nothing else is", () => {
  const message = {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Checking the docs." },
        { type: "tool_use", id: "t1", name: "WebSearch", input: { query: "ParticleEmitter FlipbookLayout" } },
        { type: "tool_use", id: "t2", name: "WebFetch", input: { url: "https://create.roblox.com/docs/reference/engine/classes/ParticleEmitter", prompt: "flipbook" } },
        { type: "tool_use", id: "t3", name: "mcp__roqer__roblox_studio", input: { operation: "get_place_info" } },
        { type: "tool_use", id: "t4", name: "WebSearch", input: { notAQuery: 1 } },
      ],
    },
  };
  assert.deepEqual(webToolUses(message), [
    { label: "Searched the web", detail: "ParticleEmitter FlipbookLayout" },
    { label: "Read a web page", detail: "https://create.roblox.com/docs/reference/engine/classes/ParticleEmitter" },
  ]);
  assert.deepEqual(webToolUses({ ...message, parent_tool_use_id: "sub" }), [], "a subagent's searches are not the main agent's");
  assert.deepEqual(webToolUses({ type: "assistant", message: { content: "no blocks" } }), []);
  assert.deepEqual(CLAUDE_WEB_TOOLS, ["WebSearch", "WebFetch"]);
});

test("Claude's system prompt carries the project's instructions, and editing them starts a new process", async () => {
  const sessions = new ProviderSessionStore<ClaudeSession>();
  const provider = savingLauncher();
  const planner = createClaudePlanner({ ...PLANNER_DEFAULTS, launcher: provider.launcher, chatId: "chat-1", sessions });
  const { context } = makeContext(new AbortController());

  await planner.run({ ...context, projectInstructions: "Use Knit for services." });
  assert.match(provider.launches[0].systemPrompt, /<\/run-settings>\s+<project-instructions>[\s\S]*Use Knit for services\.\n<\/project-instructions>\s+<\/developer-instructions>/);

  const second = { ...followUp(context, "Answer 1", "Again."), projectInstructions: "Use Knit for services." };
  await planner.run(second);
  assert.equal(provider.launches.length, 1, "unchanged instructions keep the process");

  await planner.run({ ...followUp(second, "Answer 2", "And again."), projectInstructions: "Use Nevermore." });
  assert.equal(provider.launches.length, 2);
  assert.equal(provider.launches[0].child.killed, true);
  assert.match(provider.launches[1].systemPrompt, /Use Nevermore\./);
  assert.doesNotMatch(provider.launches[1].systemPrompt, /Use Knit/);
  await sessions.closeAll();
});

test("a Claude Code that refuses --thinking-display is run again once without it, and says so", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const { context } = makeContext(controller);
  const launches: string[][] = [];
  let refused = 0;
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    thinkingSummaries: true,
    onThinkingDisplayRefused: () => { refused += 1; },
    launcher: { launch: async (args) => {
      launches.push(args);
      const child = new FakeChildProcess();
      if (args.includes("--thinking-display")) {
        // What commander prints for an option it does not know, before any output.
        child.stderr.write("error: unknown option '--thinking-display'\n");
        setImmediate(() => child.finish(1));
      } else {
        setImmediate(() => {
          child.writeLine({ type: "system", subtype: "init", tools: PROVIDER_TOOLS });
          child.writeLine({ type: "result", subtype: "success", result: "Done without summaries." });
        });
      }
      return child.asChild();
    } },
  });
  assert.equal(await planner.run(context), "Done without summaries.");
  assert.equal(launches.length, 2);
  assert.ok(launches[0].includes("--thinking-display"));
  assert.ok(!launches[1].includes("--thinking-display"));
  assert.equal(refused, 1);
});

test("only a refusal of --thinking-display counts as one; another failure is not retried", { timeout: 5000 }, async () => {
  assert.equal(refusedThinkingDisplay(new Error("Claude Code exited (1). error: unknown option '--thinking-display'")), true);
  assert.equal(refusedThinkingDisplay(new Error("Claude Code exited (1). error: option '--thinking-display <mode>' argument 'summarized' is invalid.")), true);
  assert.equal(refusedThinkingDisplay(new Error("Claude Code exited (1). error: unknown option '--frobnicate'")), false);
  assert.equal(refusedThinkingDisplay(new Error("Claude Code exited (1). Not logged in")), false);

  const controller = new AbortController();
  const { context } = makeContext(controller);
  let launches = 0;
  const planner = createClaudePlanner({
    ...PLANNER_DEFAULTS,
    thinkingSummaries: true,
    launcher: { launch: async () => {
      launches += 1;
      const child = new FakeChildProcess();
      child.stderr.write("Not logged in\n");
      setImmediate(() => child.finish(1));
      return child.asChild();
    } },
  });
  await assert.rejects(planner.run(context), /Not logged in/);
  assert.equal(launches, 1);
});

test("on a Claude Code without reasoning summaries, the run's reasoning total never drops between responses", { timeout: 5000 }, async () => {
  const totals: number[] = [];
  const run = await noteRun({}, () => ({ reasoningTokens: (tokens: number) => totals.push(tokens) }));
  try {
    run.echo(0);
    const event = (value: Record<string, unknown>) => run.child.writeLine({ type: "stream_event", parent_tool_use_id: null, event: value });
    // First response: estimates only, and it ends without its own figure.
    event({ type: "message_start", message: { usage: {} } });
    run.child.writeLine({ type: "system", subtype: "thinking_tokens", estimated_tokens: 120, estimated_tokens_delta: 120 });
    event({ type: "message_delta", usage: { output_tokens: 140 } });
    // Second response: a new estimate, then its own figure.
    event({ type: "message_start", message: { usage: {} } });
    run.child.writeLine({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50, estimated_tokens_delta: 50 });
    event({ type: "message_delta", usage: { output_tokens: 90, output_tokens_details: { thinking_tokens: 60 } } });
    run.child.writeLine({ type: "result", subtype: "success", result: "Done." });
    assert.equal(await run.running, "Done.");
    assert.deepEqual(totals, [120, 170, 180]);
    for (let index = 1; index < totals.length; index += 1) assert.ok(totals[index] >= totals[index - 1], `${totals.join(", ")}`);
  } finally {
    await run.cleanup();
  }
});

import { backgroundTaskUpdate } from "./claude-planner";

test("at Ultra, Claude Code starts at Max with ultracode on and its Workflow tool, and below it without them", { timeout: 3000 }, async () => {
  const ultra = await noteRun({ effort: "ultra" });
  try {
    const args = ultra.args();
    assert.equal(argAfter(args, "--effort"), "max", "ultracode is not a level of --effort");
    assert.deepEqual(JSON.parse(argAfter(args, "--settings") ?? "{}"), { ultracode: true, enableWorkflows: true });
    assert.equal(argAfter(args, "--tools"), "Workflow", "the only tool of Claude Code's own it gets");
    assert.ok(argAfter(args, "--allowedTools")?.split(",").includes("Workflow"));
  } finally {
    await ultra.cleanup();
  }
  const max = await noteRun({ effort: "max" });
  try {
    const args = max.args();
    assert.equal(argAfter(args, "--effort"), "max");
    assert.equal(args.includes("--settings"), false);
    assert.equal(argAfter(args, "--tools"), "");
    assert.equal(argAfter(args, "--allowedTools")?.split(",").includes("Workflow"), false);
  } finally {
    await max.cleanup();
  }
});

const workflowRunning = (taskIds: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: taskIds.map((task_id) => ({ task_id, task_type: "local_workflow", description: "Audit the map" })) });

test("a turn that ends while its workflow runs does not end the run; the turn Claude Code starts when it finishes does", { timeout: 3000 }, async () => {
  const run = await noteRun({ effort: "ultra" });
  try {
    run.echo(0);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Auditing the map with three agents." }] } });
    run.child.writeLine(workflowRunning(["task-1"]));
    run.child.writeLine({ type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_workflow", description: "Audit the map" });
    run.child.writeLine({ type: "result", subtype: "success", result: "Auditing the map with three agents." });
    await sleep(80);
    assert.equal(run.finished(), false, "the workflow is still running");
    run.child.writeLine({ type: "system", subtype: "task_progress", task_id: "task-1", description: "Audit: spawn points" });
    run.child.writeLine({ type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", summary: "Dynamic workflow \"Audit the map\" completed" });
    run.child.writeLine(workflowRunning([]));
    await sleep(40);
    assert.equal(run.finished(), false, "waiting for the turn that reads the workflow");
    run.child.writeLine({ type: "system", subtype: "init", tools: [...PROVIDER_TOOLS, "Workflow"] });
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Found two unreachable spawns." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "Found two unreachable spawns." });
    assert.equal(await run.running, "Auditing the map with three agents.\n\nFound two unreachable spawns.");
    assert.ok(run.statuses.includes("Started a workflow"));
    assert.ok(run.statuses.includes("Workflow finished"));
    assert.equal(run.kept(), true, "nothing runs in the process any more");
  } finally {
    await run.cleanup();
  }
});

test("a workflow whose follow-up turn never starts ends the run with what it has", { timeout: 3000 }, async () => {
  const run = await noteRun({ effort: "ultra", noteTurnTimeoutMs: 60 });
  try {
    run.echo(0);
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "Started the audit." }] } });
    run.child.writeLine(workflowRunning(["task-1"]));
    run.child.writeLine({ type: "result", subtype: "success", result: "Started the audit." });
    run.child.writeLine({ type: "system", subtype: "task_notification", task_id: "task-1", status: "failed", summary: "Dynamic workflow \"Audit the map\" failed" });
    run.child.writeLine(workflowRunning([]));
    assert.equal(await run.running, "Started the audit.");
    assert.ok(run.statuses.includes("Workflow failed"));
  } finally {
    await run.cleanup();
  }
});

test("stopping a run during its workflow ends the Claude Code process the workflow runs in", { timeout: 3000 }, async () => {
  const run = await noteRun({ effort: "ultra" });
  try {
    run.echo(0);
    run.child.writeLine(workflowRunning(["task-1"]));
    run.child.writeLine({ type: "result", subtype: "success", result: "Started the audit." });
    await sleep(20);
    run.controller.abort();
    await assert.rejects(run.running, /cancelled/);
    assert.equal(run.child.killed, true);
    assert.equal(run.kept(), false);
  } finally {
    await run.cleanup();
  }
});

test("Claude Code's background-task messages are read for the run's activity, and nothing else is", () => {
  assert.deepEqual(backgroundTaskUpdate(workflowRunning(["a", "b"])), { kind: "running", taskIds: ["a", "b"] });
  assert.deepEqual(backgroundTaskUpdate({ type: "system", subtype: "background_tasks_changed", tasks: [] }), { kind: "running", taskIds: [] });
  assert.deepEqual(backgroundTaskUpdate({ type: "system", subtype: "task_started", description: "Audit the map" }), { kind: "started", description: "Audit the map" });
  assert.deepEqual(backgroundTaskUpdate({ type: "system", subtype: "task_notification", status: "completed", summary: "Done" }), { kind: "ended", status: "completed", summary: "Done" });
  assert.equal(backgroundTaskUpdate({ type: "system", subtype: "init" }), null);
  assert.equal(backgroundTaskUpdate({ type: "assistant", subtype: "task_started" }), null);
});

test("a workflow that finishes before its turn's result still gets the turn Claude Code starts to read it", { timeout: 3000 }, async () => {
  const run = await noteRun({ effort: "ultra" });
  try {
    run.echo(0);
    run.child.writeLine(workflowRunning(["task-1"]));
    run.child.writeLine({ type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", summary: "Dynamic workflow \"Count\" completed" });
    run.child.writeLine(workflowRunning([]));
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "The workflow is running." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "The workflow is running." });
    await sleep(60);
    assert.equal(run.finished(), false, "Claude Code starts a turn for the finished workflow");
    run.child.writeLine({ type: "system", subtype: "init", tools: [...PROVIDER_TOOLS, "Workflow"] });
    run.child.writeLine({ type: "assistant", message: { content: [{ type: "text", text: "It returned 42." }] } });
    run.child.writeLine({ type: "result", subtype: "success", result: "It returned 42." });
    assert.equal(await run.running, "The workflow is running.\n\nIt returned 42.");
    assert.equal(run.kept(), true);
  } finally {
    await run.cleanup();
  }
});

test("a run is not called stalled while a workflow runs, however quiet its sub-agents are", { timeout: 3000 }, async () => {
  const run = await noteRun({ effort: "ultra", stallMs: 60 });
  try {
    run.echo(0);
    run.child.writeLine(workflowRunning(["task-1"]));
    run.child.writeLine({ type: "result", subtype: "success", result: "Started." });
    await sleep(250);
    assert.equal(run.finished(), false, "a quiet workflow is not a stall");
    run.child.writeLine({ type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", summary: "Done" });
    run.child.writeLine(workflowRunning([]));
    run.child.writeLine({ type: "system", subtype: "init", tools: [...PROVIDER_TOOLS, "Workflow"] });
    run.child.writeLine({ type: "result", subtype: "success", result: "All checked." });
    assert.equal(await run.running, "Started.\n\nAll checked.");
  } finally {
    await run.cleanup();
  }
});
