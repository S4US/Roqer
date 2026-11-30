import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ImageBackground, ImageSize } from "../../shared/image-generation";
import type { ChatGptModelCatalog, ChatGptStatus } from "../../shared/provider";
import type { AppServerNotification, AppServerRequestHandler } from "../codex-app-server";
import type { GeneratedImages, ImageRequest, ImageSource } from "./openai-images";

/**
 * Pictures from the ChatGPT plan the user connected, through Codex's own
 * image generation tool.
 *
 * Roqer's runs keep that tool off, because a built-in Codex tool acts on its
 * own, outside Roqer's approvals. Here it is the whole point, so the image
 * call gets a Codex process of its own: started with every other built-in
 * tool still off, a read-only sandbox, no Roqer tools, and one thread per
 * picture with an instruction to draw that picture and nothing else. The
 * picture comes back inside the item as base64, so nothing is read from a
 * path the model chose. Anything else the model starts ends the call.
 *
 * Each picture counts against the plan's image allowance, like a picture made
 * in ChatGPT itself. Codex keeps its own copy under the Codex home, which is
 * removed once read.
 */

/** The Codex client calls this source makes. */
export type CodexImageClient = {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  subscribe(listener: (notification: AppServerNotification) => void): () => void;
  handleRequests(handler: AppServerRequestHandler): () => void;
  listChatGptModels(): Promise<ChatGptModelCatalog>;
  getChatGptStatus(refreshToken?: boolean): Promise<ChatGptStatus>;
  close(): void;
};

/** Makes the picture to keep from what Codex sent: a PNG at the asked size, or undefined when it cannot be read. */
export type PictureConverter = (bytes: Buffer, size: ImageSize) => Buffer | undefined;

export type CodexImageSourceOptions = Readonly<{
  /** A fresh client on Roqer's Codex home with image generation left on; this source closes it. */
  createClient: () => CodexImageClient;
  /** Roqer's Codex home, whose saved copies of the pictures are removed once read. */
  codexHome?: string;
  convert: PictureConverter;
  /** Where a reference picture is written for the call; defaults to the system temp folder. */
  temporaryRoot?: string;
}>;

/** Thread items that carry no action: the prompt, the model's words and reasoning, and the picture. */
const PASSIVE_ITEMS: ReadonlySet<string> = new Set([
  "userMessage", "agentMessage", "reasoning", "plan", "contextCompaction", "imageGeneration",
]);

const DEVELOPER_INSTRUCTIONS = [
  "You make pictures for a Roblox game with your image generation tool, and nothing else.",
  "Make exactly one picture for each request, following it closely: no extra versions, no text in the picture unless asked.",
  "Use no other tool. Do not ask questions. After the picture, reply with one short line.",
].join(" ");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The shape and ground, in words: the image tool takes them only from the prompt. */
export function codexImagePrompt(request: Pick<ImageRequest, "prompt" | "background" | "size">, hasReference: boolean): string {
  const [width, height] = request.size.split("x").map(Number);
  const shape = width === height ? "square" : width > height ? "landscape (3:2)" : "portrait (2:3)";
  const ground: Record<ImageBackground, string> = {
    transparent: "on a fully transparent background",
    black: "on a solid pure black background with nothing else in the frame",
    opaque: "filling the frame, with an opaque background",
  };
  return [
    hasReference ? "Use the attached picture as the reference to vary." : "",
    `Make one ${shape} picture, ${ground[request.background]}: ${request.prompt.trim()}`,
  ].filter((line) => line !== "").join("\n");
}

/** The model that drives the call: the account's default, at its lightest effort. The picture comes from the image tool either way. */
export function codexDriver(catalog: ChatGptModelCatalog): { model: string; effort: string } | undefined {
  const model = catalog.models.find((entry) => entry.id === catalog.defaultModelId) ?? catalog.models[0];
  if (model === undefined) return undefined;
  const effort = model.supportedReasoningEfforts[0]?.reasoningEffort ?? model.defaultReasoningEffort;
  return { model: model.id, effort };
}

function failureMessage(failure: unknown): string {
  if (isRecord(failure) && failure.type === "usageLimitExceeded") {
    const resets = typeof failure.resetsAt === "number" && failure.resetsAt > 0
      ? ` It resets ${new Date(failure.resetsAt * 1000).toLocaleString()}.`
      : "";
    return `Your ChatGPT plan has reached its image limit, so no picture was made.${resets}`;
  }
  return "ChatGPT could not make the picture.";
}

/** Whether `file` is inside `directory`, by resolved path. */
function isWithin(file: string, directory: string): boolean {
  const target = path.resolve(file);
  const root = path.resolve(directory) + path.sep;
  return process.platform === "win32" ? target.toLowerCase().startsWith(root.toLowerCase()) : target.startsWith(root);
}

/** One picture: inline, or (sent by file id) only as Codex's saved copy. */
type Drawn = { bytes?: Buffer; revisedPrompt?: string; savedPath?: string };

export class CodexImageSource implements ImageSource {
  readonly label = "ChatGPT";
  private readonly options: CodexImageSourceOptions;

  constructor(options: CodexImageSourceOptions) {
    this.options = options;
  }

  async generate(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImages> {
    const client = this.options.createClient();
    let referenceFolder: string | undefined;
    // Codex asks nothing of a thread with approvals off; anything it asks anyway is refused.
    const stopRequests = client.handleRequests(async () => { throw new Error("Roqer's image call answers no requests."); });
    try {
      const status = await client.getChatGptStatus();
      if (status.kind !== "signed-in") throw new Error("Connect ChatGPT in Roqer's Settings first: pictures come from the ChatGPT plan signed in there.");
      const driver = codexDriver(await client.listChatGptModels());
      if (driver === undefined) throw new Error("Codex listed no ChatGPT models for this account, so no picture was made.");
      let referencePath: string | undefined;
      if (request.reference !== undefined) {
        referenceFolder = await fs.mkdtemp(path.join(this.options.temporaryRoot ?? os.tmpdir(), "roqer-image-ref-"));
        referencePath = path.join(referenceFolder, path.basename(request.reference.name) || "reference.png");
        await fs.writeFile(referencePath, request.reference.bytes);
      }
      // One thread per picture, side by side: each is asked for one, so the count is exact.
      const settled = await Promise.allSettled(Array.from({ length: request.count }, () =>
        this.drawOne(client, request, driver, referencePath, referenceFolder ?? os.tmpdir(), signal)));
      const drawn = settled.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
      const images: Buffer[] = [];
      try {
        for (const picture of drawn) {
          const bytes = picture.bytes ?? await this.readSaved(picture.savedPath);
          const converted = bytes === undefined ? undefined : this.options.convert(bytes, request.size);
          if (converted !== undefined) images.push(converted);
        }
      } finally {
        for (const picture of drawn) await this.forget(picture.savedPath);
      }
      // A picture already drawn is spent on the plan, so it is returned even
      // when another failed; the call fails only when nothing came of it.
      if (images.length === 0) {
        const failed = settled.find((outcome) => outcome.status === "rejected");
        if (failed !== undefined) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
        throw new Error("ChatGPT sent a picture Roqer could not read.");
      }
      const revisedPrompt = drawn.find((picture) => picture.revisedPrompt !== undefined)?.revisedPrompt;
      return { images, model: `ChatGPT image generation (${driver.model})`, ...(revisedPrompt === undefined ? {} : { revisedPrompt }) };
    } finally {
      stopRequests();
      client.close();
      if (referenceFolder !== undefined) await fs.rm(referenceFolder, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Whether a path Codex reported lies in its images folder under Roqer's
   * Codex home: the only place this source reads or removes. Compared by real
   * path, because Codex reports the resolved one and the data folder may be
   * reached through a link.
   */
  private async inImagesFolder(savedPath: string | undefined): Promise<boolean> {
    if (savedPath === undefined || this.options.codexHome === undefined) return false;
    const real = (target: string) => fs.realpath(target).catch(() => path.resolve(target));
    return isWithin(await real(savedPath), await real(path.join(this.options.codexHome, "generated_images")));
  }

  /** A picture Codex sent by file id rather than inline: its saved copy. */
  private async readSaved(savedPath: string | undefined): Promise<Buffer | undefined> {
    if (savedPath === undefined || !await this.inImagesFolder(savedPath)) return undefined;
    return fs.readFile(savedPath).catch(() => undefined);
  }

  /** Remove Codex's own copy of a picture, only from its images folder under Roqer's Codex home. */
  private async forget(savedPath: string | undefined): Promise<void> {
    if (savedPath === undefined || !await this.inImagesFolder(savedPath)) return;
    await fs.rm(savedPath, { force: true }).catch(() => undefined);
    // The thread's folder goes too once it is empty.
    await fs.rmdir(path.dirname(savedPath)).catch(() => undefined);
  }

  private async drawOne(
    client: CodexImageClient,
    request: ImageRequest,
    driver: { model: string; effort: string },
    referencePath: string | undefined,
    cwd: string,
    signal: AbortSignal,
  ): Promise<Drawn> {
    if (signal.aborted) throw new Error("The image call was stopped.");
    const started: unknown = await client.request("thread/start", {
      model: driver.model,
      modelProvider: "openai",
      cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      environments: [],
      ephemeral: true,
      serviceName: "studio_workbench",
      developerInstructions: DEVELOPER_INSTRUCTIONS,
    });
    const threadId = isRecord(started) && isRecord(started.thread) && typeof started.thread.id === "string" ? started.thread.id : null;
    if (threadId === null) throw new Error("Codex did not start the image call.");

    let turnId: string | null = null;
    let settle: { resolve: (value: Drawn) => void; reject: (error: Error) => void } | undefined;
    const outcome = new Promise<Drawn>((resolve, reject) => { settle = { resolve, reject }; });
    // It may settle before it is awaited, while the turn is still being started.
    outcome.catch(() => undefined);
    let picture: Drawn | undefined;
    let reply = "";
    let failure: string | undefined;
    const interrupt = () => {
      if (turnId !== null) void client.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
    };
    const stop = (error: Error) => { interrupt(); settle?.reject(error); };
    const onAbort = () => stop(new Error("The image call was stopped."));
    signal.addEventListener("abort", onAbort, { once: true });

    const unsubscribe = client.subscribe((notification) => {
      const params = notification.params;
      if (params.threadId !== threadId) return;
      if (notification.method === "item/started" || notification.method === "item/completed") {
        const item = params.item;
        if (!isRecord(item) || typeof item.type !== "string") return;
        if (!PASSIVE_ITEMS.has(item.type)) {
          stop(new Error(`Codex started its "${item.type}" tool during the image call, which Roqer does not allow, so the call was stopped.`));
          return;
        }
        if (notification.method !== "item/completed") return;
        if (item.type === "agentMessage" && typeof item.text === "string") reply = item.text.trim();
        if (item.type !== "imageGeneration") return;
        if (item.failure !== null && item.failure !== undefined) failure = failureMessage(item.failure);
        // The first picture is the one asked for; a second one is not kept.
        // One sent by file id rather than inline is read from its saved copy.
        else if (picture === undefined && ((typeof item.result === "string" && item.result !== "") || typeof item.savedPath === "string")) {
          picture = {
            ...(typeof item.result === "string" && item.result !== "" ? { bytes: Buffer.from(item.result, "base64") } : {}),
            ...(typeof item.revisedPrompt === "string" && item.revisedPrompt !== "" ? { revisedPrompt: item.revisedPrompt } : {}),
            ...(typeof item.savedPath === "string" ? { savedPath: item.savedPath } : {}),
          };
        }
        return;
      }
      if (notification.method === "turn/completed") {
        const turn = isRecord(params.turn) ? params.turn : {};
        if (picture !== undefined) settle?.resolve(picture);
        else if (failure !== undefined) settle?.reject(new Error(failure));
        else if (turn.status === "failed" && isRecord(turn.error) && typeof turn.error.message === "string") settle?.reject(new Error(`ChatGPT could not make the picture: ${turn.error.message}`));
        else settle?.reject(new Error(reply === "" ? "ChatGPT made no picture." : `ChatGPT made no picture. It said: ${reply.slice(0, 400)}`));
      }
    });

    try {
      const turn: unknown = await client.request("turn/start", {
        threadId,
        input: [
          { type: "text", text: codexImagePrompt(request, referencePath !== undefined), text_elements: [] },
          ...(referencePath === undefined ? [] : [{ type: "localImage", path: referencePath }]),
        ],
        model: driver.model,
        effort: driver.effort,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        cwd,
      });
      turnId = isRecord(turn) && isRecord(turn.turn) && typeof turn.turn.id === "string" ? turn.turn.id : null;
      if (signal.aborted) interrupt();
      return await outcome;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Settings' Test: whether ChatGPT is connected and its plan can make pictures,
 * asked of Codex without making one.
 */
export async function checkCodexImages(createClient: () => CodexImageClient): Promise<{ ok: boolean; message: string }> {
  const client = createClient();
  try {
    const status = await client.getChatGptStatus();
    if (status.kind !== "signed-in") return { ok: false, message: "ChatGPT is not connected. Connect it under Settings → Models first." };
    const capabilities: unknown = await client.request("modelProvider/capabilities/read", {});
    if (!isRecord(capabilities) || capabilities.imageGeneration !== true) {
      return { ok: false, message: "Codex says this ChatGPT account cannot make pictures." };
    }
    return { ok: true, message: "ChatGPT is connected and its plan can make pictures. Each one counts against the plan's image allowance." };
  } catch (error) {
    return { ok: false, message: `Codex could not be asked: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    client.close();
  }
}
