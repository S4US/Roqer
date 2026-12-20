import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import type { ImageBackground } from "../../shared/image-generation";
import type { ProviderStatus } from "../../shared/provider";
import {
  ANTIGRAVITY_IMAGE_SUBAGENT, ANTIGRAVITY_IMAGE_TOOL, attachmentDirectory, conversationDirectory,
  createAntigravityHome, type AntigravityHome, type AntigravityHomeOptions,
} from "../antigravity-home";
import type { AntigravityLauncher } from "../antigravity-cli";
import type { PictureConverter } from "./codex-images";
import type { GeneratedImages, ImageRequest, ImageSource } from "./openai-images";

/**
 * Pictures from the Google account connected in Roqer, through Antigravity's
 * own image subagent.
 *
 * Roqer's runs refuse every built-in Antigravity tool. Here the image call
 * gets an `agy` process of its own, in a private home whose gate lets through
 * the `image-generator` subagent and its `generate_image` tool and refuses
 * everything else, Roqer's Studio tools included (the home has none). One
 * process per picture. The picture is taken from the conversation folder
 * inside that home, never from a path the model wrote, and the home is
 * removed afterwards.
 *
 * Antigravity's image tool draws opaque JPEGs: asked for transparency it
 * paints a checkerboard. So this source makes light on black, and opaque
 * decals and tiles, and refuses a transparent picture rather than return one
 * that only looks transparent.
 */

export type AntigravityImageSourceOptions = Readonly<{
  launcher: AntigravityLauncher;
  getStatus: () => Promise<ProviderStatus>;
  convert: PictureConverter;
  /** Injectable for tests. */
  createHome?: (options: AntigravityHomeOptions) => Promise<AntigravityHome>;
}>;

const PICTURE_FILE = /\.(png|jpe?g|webp)$/i;

const ARGUMENTS = [
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  // A prompt that starts with a slash is the agent's words, never a command.
  "--disable-slash-commands",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the model is asked: one picture through the image subagent, its shape and ground in words. */
export function antigravityImagePrompt(request: Pick<ImageRequest, "prompt" | "background" | "size">, referencePath?: string): string {
  const [width, height] = request.size.split("x").map(Number);
  const shape = width === height ? "1:1 (square)" : width > height ? "3:2 (landscape)" : "2:3 (portrait)";
  const ground: Record<Exclude<ImageBackground, "transparent">, string> = {
    black: "on a solid pure black background with nothing else in the frame",
    opaque: "filling the frame, with an opaque background",
  };
  return [
    `Start the ${ANTIGRAVITY_IMAGE_SUBAGENT} subagent once and have it call ${ANTIGRAVITY_IMAGE_TOOL} exactly once, then stop: one picture, no other versions, no other tools.`,
    ...(referencePath === undefined ? [] : [`Give it this picture as the reference to vary: ${referencePath}`]),
    `The picture, aspect ratio ${shape}, ${ground[request.background === "transparent" ? "opaque" : request.background]}: ${request.prompt.trim()}`,
    "When it is made, reply with one short line.",
  ].join("\n");
}

/** Every picture file under a folder, newest first. */
async function picturesIn(folder: string): Promise<Array<{ file: string; modified: number }>> {
  let entries: string[];
  try {
    entries = await fs.readdir(folder, { recursive: true });
  } catch {
    return [];
  }
  const found: Array<{ file: string; modified: number }> = [];
  for (const entry of entries) {
    if (!PICTURE_FILE.test(entry)) continue;
    const file = path.join(folder, entry);
    try {
      const details = await fs.lstat(file);
      if (details.isFile()) found.push({ file, modified: details.mtimeMs });
    } catch {
      // Gone between the listing and the look.
    }
  }
  return found.sort((left, right) => right.modified - left.modified);
}

/** Read `agy`'s stream until its result, and say what it ended with. */
function untilResult(child: ChildProcessWithoutNullStreams): Promise<{ model?: string; status: string; response: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let model: string | undefined;
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-1_000); });
    let settled = false;
    lines.on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message)) return;
      if (message.event === "init" && isRecord(message.init) && typeof message.init.model === "string") model = message.init.model;
      if (message.event === "result" && isRecord(message.result) && !settled) {
        settled = true;
        const result = message.result;
        resolve({
          ...(model === undefined ? {} : { model }),
          status: typeof result.status === "string" ? result.status : "",
          response: typeof result.response === "string" ? result.response.trim() : "",
          ...(typeof result.error === "string" ? { error: result.error } : {}),
        });
      }
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      reject(new Error(`Antigravity stopped before it finished (${code ?? "no code"}).${stderr.trim() ? ` ${stderr.trim()}` : ""}`));
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export class AntigravityImageSource implements ImageSource {
  readonly label = "Antigravity";
  private readonly options: AntigravityImageSourceOptions;

  constructor(options: AntigravityImageSourceOptions) {
    this.options = options;
  }

  async generate(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImages> {
    if (request.background === "transparent") {
      throw new Error("Antigravity's image tool makes opaque pictures, so it cannot make a transparent one. Ask for kind light (drawn on black and used with LightEmission), a decal or a tile, or draw a transparent texture in Blender.");
    }
    const status = await this.options.getStatus();
    if (status.kind !== "signed-in") throw new Error("Connect Antigravity in Roqer's Settings first: pictures come from the Google account signed in there.");
    // One process per picture, side by side: each is asked for one.
    const settled = await Promise.allSettled(Array.from({ length: request.count }, () => this.drawOne(request, signal)));
    const drawn = settled.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
    const images = drawn.flatMap((picture) => {
      const converted = this.options.convert(picture.bytes, request.size);
      return converted === undefined ? [] : [converted];
    });
    // A picture already drawn is spent on the plan, so it is returned even
    // when another failed; the call fails only when nothing came of it.
    if (images.length === 0) {
      const failed = settled.find((outcome) => outcome.status === "rejected");
      if (failed !== undefined) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
      throw new Error("Antigravity sent a picture Roqer could not read.");
    }
    return { images, model: `Antigravity image generation${drawn[0]?.model === undefined ? "" : ` (${drawn[0].model})`}` };
  }

  private async drawOne(request: ImageRequest, signal: AbortSignal): Promise<{ bytes: Buffer; model?: string }> {
    if (signal.aborted) throw new Error("The image call was stopped.");
    const home = await (this.options.createHome ?? createAntigravityHome)({ imageGeneration: true });
    let child: ChildProcessWithoutNullStreams | undefined;
    const onAbort = () => child?.kill();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      let referencePath: string | undefined;
      if (request.reference !== undefined) {
        // The attachments folder is one the gate lets the model read.
        referencePath = path.join(attachmentDirectory(home.workspace), path.basename(request.reference.name) || "reference.png");
        await fs.writeFile(referencePath, request.reference.bytes);
      }
      child = await this.options.launcher.launch(ARGUMENTS, home);
      const finished = untilResult(child);
      child.stdin.write(`${JSON.stringify({ event: "user", message: { content: [{ type: "text", text: antigravityImagePrompt(request, referencePath) }] } })}\n`);
      const result = await finished;
      child.stdin.end();
      if (signal.aborted) throw new Error("The image call was stopped.");
      if (result.status !== "SUCCESS") throw new Error(`Antigravity could not make the picture: ${result.error ?? result.status}`);
      // The newest picture in the conversation's own folder: the subagent's
      // last word when it drew more than once.
      const pictures = await picturesIn(conversationDirectory(home.home));
      if (pictures.length === 0) {
        throw new Error(result.response === "" ? "Antigravity made no picture." : `Antigravity made no picture. It said: ${result.response.slice(0, 400)}`);
      }
      return { bytes: await fs.readFile(pictures[0].file), ...(result.model === undefined ? {} : { model: result.model }) };
    } catch (error) {
      if (signal.aborted) throw new Error("The image call was stopped.");
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (child !== undefined && child.exitCode === null) child.kill();
      await home.remove();
    }
  }
}

/** Settings' Test: whether Antigravity is connected, asked without making a picture. */
export async function checkAntigravityImages(getStatus: () => Promise<ProviderStatus>): Promise<{ ok: boolean; message: string }> {
  try {
    const status = await getStatus();
    if (status.kind !== "signed-in") return { ok: false, message: "Antigravity is not connected. Connect it under Settings → Models first." };
    return { ok: true, message: "Antigravity is connected. Its image tool makes opaque pictures: light on black, decals and tiles, not transparent ones. Each one counts against the Google plan." };
  } catch (error) {
    return { ok: false, message: `Antigravity could not be asked: ${error instanceof Error ? error.message : String(error)}` };
  }
}
