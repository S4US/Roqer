import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type { ProviderStatus } from "../../shared/provider";
import { attachmentDirectory, conversationDirectory, type AntigravityHome, type AntigravityHomeOptions } from "../antigravity-home";
import { AntigravityImageSource, antigravityImagePrompt, checkAntigravityImages } from "./antigravity-images";
import type { ImageRequest } from "./openai-images";

const request: ImageRequest = { prompt: "a soft golden ring", kind: "light", background: "black", size: "1024x1024", count: 1, quality: "medium" };
const signedIn = async (): Promise<ProviderStatus> => ({ kind: "signed-in", message: "Signed in." } as ProviderStatus);
const convert = (bytes: Buffer, size: string) => Buffer.from(`${size}:${bytes.toString()}`);

/** What one fake `agy` process does with the prompt it is sent, in its private home. */
type Behaviour = (home: AntigravityHome, prompt: string, child: FakeChild) => Promise<void>;
type FakeChild = ChildProcessWithoutNullStreams & { say: (message: unknown) => void; killed: boolean };

function fakeAgy(behaviours: Behaviour[]) {
  const homes: AntigravityHome[] = [];
  const homeOptions: AntigravityHomeOptions[] = [];
  const launches: string[][] = [];
  const createHome = async (options: AntigravityHomeOptions): Promise<AntigravityHome> => {
    homeOptions.push(options);
    const root = await mkdtemp(join(tmpdir(), "roqer-agy-image-test-"));
    const home: AntigravityHome = {
      home: join(root, "home"),
      workspace: join(root, "workspace"),
      webSearch: false,
      remove: () => rm(root, { recursive: true, force: true }),
    };
    await mkdir(attachmentDirectory(home.workspace), { recursive: true });
    await mkdir(conversationDirectory(home.home), { recursive: true });
    homes.push(home);
    return home;
  };
  const launcher = {
    async launch(args: string[], home: AntigravityHome): Promise<ChildProcessWithoutNullStreams> {
      launches.push(args);
      const behaviour = behaviours.shift();
      assert.ok(behaviour, "no scripted agy process");
      const child = new EventEmitter() as FakeChild;
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      Object.assign(child, { stdout, stderr: new PassThrough(), stdin, exitCode: null, killed: false });
      child.say = (message) => stdout.write(`${JSON.stringify(message)}\n`);
      child.kill = (() => { child.killed = true; (child as { exitCode: number | null }).exitCode = 1; child.emit("exit", 1); return true; }) as FakeChild["kill"];
      let input = "";
      stdin.on("data", (chunk: Buffer) => {
        input += chunk.toString();
        if (!input.includes("\n")) return;
        const prompt = (JSON.parse(input.split("\n")[0]) as { message: { content: Array<{ text: string }> } }).message.content[0].text;
        void behaviour(home, prompt, child);
      });
      return child;
    },
  };
  return { createHome, launcher, homes, homeOptions, launches };
}

/** Draw a picture into the conversation folder and finish, as `agy`'s image subagent does. */
const draws = (...names: string[]): Behaviour => async (home, _prompt, child) => {
  child.say({ event: "init", init: { model: "gemini-3.8-flash-low" } });
  const folder = join(conversationDirectory(home.home), "conversation-1");
  await mkdir(folder, { recursive: true });
  for (const name of names) {
    await writeFile(join(folder, `${name}.jpg`), name);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  child.say({ event: "result", result: { status: "SUCCESS", response: "Made it.\n" } });
};

test("the prompt asks for one picture from the image subagent, with its shape and ground", () => {
  const prompt = antigravityImagePrompt(request);
  assert.match(prompt, /image-generator subagent once and have it call generate_image exactly once/);
  assert.match(prompt, /aspect ratio 1:1 \(square\), on a solid pure black background/);
  assert.match(antigravityImagePrompt({ ...request, background: "opaque", size: "1536x1024" }, "C:/w/attachments/ref.png"), /reference to vary: C:\/w\/attachments\/ref\.png[\s\S]*3:2 \(landscape\), filling the frame/);
});

test("a transparent picture is refused before anything starts: the tool draws opaque", async () => {
  const agy = fakeAgy([]);
  const source = new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome });
  await assert.rejects(source.generate({ ...request, kind: "matter", background: "transparent" }, new AbortController().signal), /cannot make a transparent one/);
  assert.equal(agy.launches.length, 0);
});

test("each picture gets a private image home, comes from its conversation folder, and the home is removed", async () => {
  const agy = fakeAgy([draws("first"), draws("second")]);
  const source = new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome });
  const made = await source.generate({ ...request, count: 2, size: "512x512" }, new AbortController().signal);
  assert.deepEqual(made.images.map(String).sort(), ["512x512:first", "512x512:second"]);
  assert.match(made.model, /gemini-3\.8-flash-low/);
  assert.equal(agy.homeOptions.length, 2, "one process and home per picture");
  assert.ok(agy.homeOptions.every((options) => options.imageGeneration === true && options.mcp === undefined), "image homes have no Roqer tools");
  assert.ok(agy.launches.every((args) => args.includes("--disable-slash-commands")));
  assert.ok(agy.homes.every((home) => !existsSync(home.home)), "every home is removed");
});

test("when the subagent draws twice, its last picture is kept", async () => {
  const agy = fakeAgy([draws("checkerboard", "on_black")]);
  const made = await new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome })
    .generate(request, new AbortController().signal);
  assert.deepEqual(made.images.map(String), ["1024x1024:on_black"]);
});

test("a finished run with no picture passes on what the model said", async () => {
  const agy = fakeAgy([async (_home, _prompt, child) => {
    child.say({ event: "result", result: { status: "SUCCESS", response: "Image generation is not available here." } });
  }]);
  await assert.rejects(new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome })
    .generate(request, new AbortController().signal), /made no picture\. It said: Image generation is not available here\./);
  assert.ok(agy.homes.every((home) => !existsSync(home.home)));
});

test("an error result and an early exit are reported", async () => {
  const errored = fakeAgy([async (_home, _prompt, child) => { child.say({ event: "result", result: { status: "ERROR", error: "quota exhausted" } }); }]);
  await assert.rejects(new AntigravityImageSource({ launcher: errored.launcher, getStatus: signedIn, convert, createHome: errored.createHome })
    .generate(request, new AbortController().signal), /could not make the picture: quota exhausted/);
  const crashed = fakeAgy([async (_home, _prompt, child) => { child.emit("exit", 3); }]);
  await assert.rejects(new AntigravityImageSource({ launcher: crashed.launcher, getStatus: signedIn, convert, createHome: crashed.createHome })
    .generate(request, new AbortController().signal), /stopped before it finished \(3\)/);
});

test("a reference is put in the home's attachments folder, which the gate lets the model read", async () => {
  let seen = "";
  const agy = fakeAgy([async (home, prompt, child) => {
    seen = prompt;
    const reference = join(attachmentDirectory(home.workspace), "ring.png");
    assert.equal(await readFile(reference, "utf8"), "earlier picture");
    await draws("varied")(home, prompt, child);
  }]);
  await new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome })
    .generate({ ...request, reference: { bytes: Buffer.from("earlier picture"), name: "ring.png" } }, new AbortController().signal);
  assert.match(seen, /reference to vary: .*attachments.ring\.png/);
});

test("stopping the run kills the process and removes its home", async () => {
  let child: FakeChild | undefined;
  const agy = fakeAgy([async (_home, _prompt, started) => { child = started; }]);
  const controller = new AbortController();
  const made = new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome }).generate(request, controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(made, /stopped/);
  assert.equal(child?.killed, true);
  assert.ok(agy.homes.every((home) => !existsSync(home.home)));
});

test("signed out of Antigravity: nothing starts, and Test says so without drawing", async () => {
  const agy = fakeAgy([]);
  const signedOut = async (): Promise<ProviderStatus> => ({ kind: "signed-out", message: "Signed out." });
  await assert.rejects(new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedOut, convert, createHome: agy.createHome })
    .generate(request, new AbortController().signal), /Connect Antigravity in Roqer's Settings/);
  assert.equal(agy.launches.length, 0);
  assert.match((await checkAntigravityImages(signedOut)).message, /not connected/);
  const ready = await checkAntigravityImages(signedIn);
  assert.equal(ready.ok, true);
  assert.match(ready.message, /opaque pictures/);
});

test("when one of two pictures fails, the one drawn is still returned", async () => {
  const agy = fakeAgy([draws("kept"), async (_home, _prompt, child) => {
    child.say({ event: "result", result: { status: "SUCCESS", response: "Not this one." } });
  }]);
  const made = await new AntigravityImageSource({ launcher: agy.launcher, getStatus: signedIn, convert, createHome: agy.createHome })
    .generate({ ...request, count: 2 }, new AbortController().signal);
  assert.deepEqual(made.images.map(String), ["1024x1024:kept"]);
  assert.ok(agy.homes.every((home) => !existsSync(home.home)));
});
