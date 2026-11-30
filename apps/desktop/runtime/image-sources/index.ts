import type { ImageSourceKind } from "../../shared/image-generation";
import type { ProviderStatus } from "../../shared/provider";
import type { AntigravityLauncher } from "../antigravity-cli";
import { AntigravityImageSource, checkAntigravityImages } from "./antigravity-images";
import { checkCodexImages, CodexImageSource, type CodexImageClient, type PictureConverter } from "./codex-images";
import { checkImageSource, OpenAiImageSource, type ImageSource } from "./openai-images";
import { checkOpenRouterSource, OpenRouterImageSource } from "./openrouter-images";

/** What the ChatGPT source needs from the main process: a Codex client with image generation on, and a way to read what it draws. */
export type CodexImageAccess = Readonly<{
  createClient: () => CodexImageClient;
  codexHome?: string;
  convert: PictureConverter;
}>;

/** What the Google plan source needs from the main process: Antigravity's CLI and its sign-in. */
export type AntigravityImageAccess = Readonly<{
  launcher: AntigravityLauncher;
  getStatus: () => Promise<ProviderStatus>;
  convert: PictureConverter;
}>;

/** The saved settings a source is built from, with the key already decrypted. */
export type ImageSourceChoice = Readonly<{
  source: ImageSourceKind;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  fetch?: typeof globalThis.fetch;
  codex?: CodexImageAccess;
  antigravity?: AntigravityImageAccess;
}>;

function codexAccess(choice: ImageSourceChoice): CodexImageAccess {
  if (choice.codex === undefined) throw new Error("Roqer could not reach Codex for the ChatGPT image source.");
  return choice.codex;
}

function antigravityAccess(choice: ImageSourceChoice): AntigravityImageAccess {
  if (choice.antigravity === undefined) throw new Error("Roqer could not reach Antigravity for the Google image source.");
  return choice.antigravity;
}

/** The source the settings name. */
export function createImageSource(choice: ImageSourceChoice): ImageSource {
  if (choice.source === "chatgpt") return new CodexImageSource(codexAccess(choice));
  if (choice.source === "antigravity") return new AntigravityImageSource(antigravityAccess(choice));
  if (choice.source === "openrouter") {
    return new OpenRouterImageSource({ baseUrl: choice.baseUrl, model: choice.model, apiKey: choice.apiKey, ...(choice.fetch === undefined ? {} : { fetch: choice.fetch }) });
  }
  return new OpenAiImageSource({ source: choice.source, baseUrl: choice.baseUrl, model: choice.model, apiKey: choice.apiKey, ...(choice.fetch === undefined ? {} : { fetch: choice.fetch }) });
}

/** Asks the settings' source about the model without making a picture. */
export function testImageSource(choice: ImageSourceChoice, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
  if (choice.source === "chatgpt") return checkCodexImages(codexAccess(choice).createClient);
  if (choice.source === "antigravity") return checkAntigravityImages(antigravityAccess(choice).getStatus);
  return choice.source === "openrouter" ? checkOpenRouterSource(choice, signal) : checkImageSource(choice, signal);
}
