import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ChatGptModelCatalog, ChatGptStatus } from "../../shared/provider";
import type { AppServerNotification, AppServerRequestHandler } from "../codex-app-server";
import { checkCodexImages, codexDriver, codexImagePrompt, CodexImageSource, type CodexImageClient } from "./codex-images";
import type { ImageRequest } from "./openai-images";

const request: ImageRequest = { prompt: "a soft blue magic ring", kind: "matter", background: "transparent", size: "1024x1024", count: 1, quality: "medium" };

const catalog: ChatGptModelCatalog = {
  defaultModelId: "gpt-6-sol",
  models: [
    { id: "gpt-6-luna", displayName: "GPT-6-Luna", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
    { id: "gpt-6-sol", displayName: "GPT-6-Sol", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
  ],
};

type Sent = { method: string; params: Record<string, unknown> };
/** What one turn does once started: the items it reports, in order. */
type Script = (threadId: string, emit: (method: string, params: Record<string, unknown>) => void) => void;

/** A Codex app-server stand-in: each turn plays the next script. */
function fakeCodex(scripts: Script[], options: { status?: ChatGptStatus; capabilities?: unknown } = {}) {
  const sent: Sent[] = [];
  const listeners = new Set<(notification: AppServerNotification) => void>();
  let closed = 0;
  let threads = 0;
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const listener of [...listeners]) listener({ method, params });
  };
  const client: CodexImageClient = {
    async request<T>(method: string, params: unknown = {}): Promise<T> {
      sent.push({ method, params: params as Record<string, unknown> });
      if (method === "thread/start") return { thread: { id: `thread-${++threads}` } } as T;
      if (method === "turn/start") {
        const threadId = (params as { threadId: string }).threadId;
        const script = scripts.shift();
        assert.ok(script, "no scripted turn");
        setTimeout(() => script(threadId, emit), 0);
        return { turn: { id: `turn-${threadId}` } } as T;
      }
      if (method === "modelProvider/capabilities/read") return (options.capabilities ?? { imageGeneration: true, webSearch: true }) as T;
      return {} as T;
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    handleRequests: (() => () => undefined) as (handler: AppServerRequestHandler) => () => void,
    async listChatGptModels() { return catalog; },
    async getChatGptStatus() { return options.status ?? { kind: "signed-in", message: "Signed in." } as ChatGptStatus; },
    close() { closed += 1; },
  };
  return { client, sent, closed: () => closed };
}

const picture = (savedPath?: string, text = "picture"): Script => (threadId, emit) => {
  emit("item/completed", { threadId, item: { type: "agentMessage", text: "Drawing it." } });
  emit("item/completed", {
    threadId,
    item: { type: "imageGeneration", id: "ig", status: "completed", revisedPrompt: "A ring.", failure: null, result: Buffer.from(text).toString("base64"), ...(savedPath === undefined ? {} : { savedPath }) },
  });
  emit("turn/completed", { threadId, turn: { status: "completed" } });
};

/** Stands in for Electron's decoder: tags the bytes with the size it was asked for. */
const convert = (bytes: Buffer, size: string) => Buffer.from(`${size}:${bytes.toString()}`);

test("the prompt carries the shape and the ground, which the image tool takes only in words", () => {
  assert.equal(codexImagePrompt(request, false), "Make one square picture, on a fully transparent background: a soft blue magic ring");
  assert.match(codexImagePrompt({ ...request, background: "black", size: "1536x1024" }, false), /^Make one landscape \(3:2\) picture, on a solid pure black background/);
  assert.match(codexImagePrompt({ ...request, background: "opaque", size: "1024x1536" }, true), /^Use the attached picture as the reference to vary\.\nMake one portrait \(2:3\) picture, filling the frame/);
});

test("the call is driven by the account's default model at its lightest effort", () => {
  assert.deepEqual(codexDriver(catalog), { model: "gpt-6-sol", effort: "low" });
  assert.deepEqual(codexDriver({ ...catalog, defaultModelId: null }), { model: "gpt-6-luna", effort: "low" });
  assert.equal(codexDriver({ models: [], defaultModelId: null }), undefined);
});

test("each picture gets a thread of its own, comes back converted, and Codex's copy is removed", async () => {
  const home = await mkdtemp(join(tmpdir(), "roqer-codex-images-"));
  try {
    const folder = join(home, "generated_images", "thread");
    await mkdir(folder, { recursive: true });
    const first = join(folder, "one.png");
    const second = join(folder, "two.png");
    await writeFile(first, "x");
    await writeFile(second, "x");
    const outside = join(home, "elsewhere.png");
    await writeFile(outside, "x");
    // A path outside Codex's images folder is never removed, whatever the item says.
    const codex = fakeCodex([picture(first, "first"), picture(second, "second"), picture(outside, "third")]);
    const source = new CodexImageSource({ createClient: () => codex.client, codexHome: home, convert });
    const made = await source.generate({ ...request, count: 3, size: "512x512" }, new AbortController().signal);
    assert.deepEqual(made.images.map((image) => image.toString()).sort(), ["512x512:first", "512x512:second", "512x512:third"]);
    assert.equal(made.revisedPrompt, "A ring.");
    assert.match(made.model, /gpt-6-sol/);
    assert.equal(codex.sent.filter((call) => call.method === "thread/start").length, 3, "one thread per picture");
    const thread = codex.sent.find((call) => call.method === "thread/start")!.params;
    assert.equal(thread.sandbox, "read-only");
    assert.equal(thread.approvalPolicy, "never");
    assert.equal(thread.dynamicTools, undefined, "no Roqer tools on an image call");
    const turn = codex.sent.find((call) => call.method === "turn/start")!.params;
    assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
    assert.equal(turn.effort, "low");
    assert.equal(existsSync(first), false);
    assert.equal(existsSync(second), false);
    assert.equal(existsSync(folder), false, "the emptied thread folder goes too");
    assert.equal(existsSync(outside), true);
    assert.equal(codex.closed(), 1, "the call's Codex process is closed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a second picture in one turn is not kept: the call asked for one", async () => {
  const codex = fakeCodex([(threadId, emit) => {
    for (const text of ["asked", "extra"]) {
      emit("item/completed", { threadId, item: { type: "imageGeneration", status: "completed", failure: null, revisedPrompt: null, result: Buffer.from(text).toString("base64") } });
    }
    emit("turn/completed", { threadId, turn: { status: "completed" } });
  }]);
  const made = await new CodexImageSource({ createClient: () => codex.client, convert }).generate(request, new AbortController().signal);
  assert.deepEqual(made.images.map(String), ["1024x1024:asked"]);
});

test("any other tool Codex starts ends the call, and the turn is interrupted", async () => {
  const codex = fakeCodex([(threadId, emit) => {
    emit("item/started", { threadId, item: { type: "commandExecution", id: "c", command: "dir" } });
  }]);
  const source = new CodexImageSource({ createClient: () => codex.client, convert });
  await assert.rejects(source.generate(request, new AbortController().signal), /"commandExecution" tool .* which Roqer does not allow/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(codex.sent.some((call) => call.method === "turn/interrupt"));
  assert.equal(codex.closed(), 1);
});

test("the plan's image limit is said in plain words, with when it resets", async () => {
  const codex = fakeCodex([(threadId, emit) => {
    emit("item/completed", { threadId, item: { type: "imageGeneration", status: "failed", failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: null }, revisedPrompt: null, result: "" } });
    emit("turn/completed", { threadId, turn: { status: "completed" } });
  }]);
  await assert.rejects(new CodexImageSource({ createClient: () => codex.client, convert }).generate(request, new AbortController().signal), /ChatGPT plan has reached its image limit/);
});

test("a turn that ends without a picture passes on what the model said", async () => {
  const codex = fakeCodex([(threadId, emit) => {
    emit("item/completed", { threadId, item: { type: "agentMessage", text: "I can't draw that." } });
    emit("turn/completed", { threadId, turn: { status: "completed" } });
  }]);
  await assert.rejects(new CodexImageSource({ createClient: () => codex.client, convert }).generate(request, new AbortController().signal), /made no picture\. It said: I can't draw that\./);
});

test("signed out of ChatGPT: nothing is started, and Settings is named", async () => {
  const codex = fakeCodex([], { status: { kind: "signed-out", message: "Signed out." } });
  await assert.rejects(new CodexImageSource({ createClient: () => codex.client, convert }).generate(request, new AbortController().signal), /Connect ChatGPT in Roqer's Settings/);
  assert.equal(codex.sent.some((call) => call.method === "thread/start"), false);
  assert.equal(codex.closed(), 1);
});

test("a reference goes in as a local picture, written for the call and removed after", async () => {
  const root = await mkdtemp(join(tmpdir(), "roqer-codex-ref-"));
  try {
    let seen: string | undefined;
    const codex = fakeCodex([(threadId, emit) => {
      const input = codex.sent.find((call) => call.method === "turn/start")!.params.input as Array<Record<string, unknown>>;
      seen = input.find((part) => part.type === "localImage")?.path as string | undefined;
      void readFile(seen!, "utf8").then((text) => {
        assert.equal(text, "earlier picture");
        picture()(threadId, emit);
      });
    }]);
    const source = new CodexImageSource({ createClient: () => codex.client, convert, temporaryRoot: root });
    await source.generate({ ...request, reference: { bytes: Buffer.from("earlier picture"), name: "ring.png" } }, new AbortController().signal);
    assert.ok(seen?.endsWith("ring.png"));
    assert.equal(existsSync(seen!), false, "the reference copy is removed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping the run stops the call", async () => {
  const codex = fakeCodex([() => undefined]);
  const controller = new AbortController();
  const made = new CodexImageSource({ createClient: () => codex.client, convert }).generate(request, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(made, /stopped/);
  assert.ok(codex.sent.some((call) => call.method === "turn/interrupt"));
});

test("Test asks Codex whether the plan can make pictures, and makes none", async () => {
  const ready = fakeCodex([]);
  assert.deepEqual(await checkCodexImages(() => ready.client), { ok: true, message: "ChatGPT is connected and its plan can make pictures. Each one counts against the plan's image allowance." });
  assert.equal(ready.sent.some((call) => call.method === "thread/start" || call.method === "turn/start"), false);
  const refused = fakeCodex([], { capabilities: { imageGeneration: false } });
  assert.equal((await checkCodexImages(() => refused.client)).ok, false);
  const signedOut = fakeCodex([], { status: { kind: "signed-out", message: "Signed out." } });
  assert.match((await checkCodexImages(() => signedOut.client)).message, /not connected/);
});

test("Codex's copy is found through a linked data folder too", async () => {
  const root = await mkdtemp(join(tmpdir(), "roqer-codex-link-"));
  try {
    const real = join(root, "real-home");
    const folder = join(real, "generated_images", "thread");
    await mkdir(folder, { recursive: true });
    const saved = join(folder, "one.png");
    await writeFile(saved, "x");
    const linked = join(root, "linked-home");
    await symlink(real, linked, "junction");
    // Roqer knows the home by its link; Codex reports the real path.
    const codex = fakeCodex([picture(saved)]);
    await new CodexImageSource({ createClient: () => codex.client, codexHome: linked, convert }).generate(request, new AbortController().signal);
    assert.equal(existsSync(saved), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when one of two pictures fails, the one drawn is still returned, and Codex's copies go", async () => {
  const home = await mkdtemp(join(tmpdir(), "roqer-codex-partial-"));
  try {
    const folder = join(home, "generated_images", "thread");
    await mkdir(folder, { recursive: true });
    const saved = join(folder, "one.png");
    await writeFile(saved, "x");
    const codex = fakeCodex([picture(saved, "kept"), (threadId, emit) => {
      emit("item/completed", { threadId, item: { type: "agentMessage", text: "I will not draw that." } });
      emit("turn/completed", { threadId, turn: { status: "completed" } });
    }]);
    const made = await new CodexImageSource({ createClient: () => codex.client, codexHome: home, convert })
      .generate({ ...request, count: 2 }, new AbortController().signal);
    assert.deepEqual(made.images.map(String), ["1024x1024:kept"], "the plan paid for it, so it is kept");
    assert.equal(existsSync(saved), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a picture sent by file id is read from Codex's saved copy, inside its images folder only", async () => {
  const home = await mkdtemp(join(tmpdir(), "roqer-codex-fileid-"));
  try {
    const folder = join(home, "generated_images", "thread");
    await mkdir(folder, { recursive: true });
    const saved = join(folder, "one.png");
    await writeFile(saved, "from file");
    const byFile = (file: string): Script => (threadId, emit) => {
      emit("item/completed", { threadId, item: { type: "imageGeneration", status: "completed", failure: null, revisedPrompt: null, fileId: "file-1", savedPath: file } });
      emit("turn/completed", { threadId, turn: { status: "completed" } });
    };
    const codex = fakeCodex([byFile(saved)]);
    const made = await new CodexImageSource({ createClient: () => codex.client, codexHome: home, convert }).generate(request, new AbortController().signal);
    assert.deepEqual(made.images.map(String), ["1024x1024:from file"]);
    assert.equal(existsSync(saved), false);
    const outside = join(home, "elsewhere.png");
    await writeFile(outside, "not from Codex");
    const stray = fakeCodex([byFile(outside)]);
    await assert.rejects(new CodexImageSource({ createClient: () => stray.client, codexHome: home, convert }).generate(request, new AbortController().signal), /could not read/);
    assert.equal(existsSync(outside), true, "a path outside the images folder is neither read nor removed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
