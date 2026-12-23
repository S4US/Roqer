import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import readline from "node:readline";

import {
  isReasoningEffort,
  type ProviderLoginResult,
  type ProviderModel,
  type ProviderModelCatalog,
  type ProviderStatus,
  type ReasoningEffort,
} from "../shared/provider";
import { resolveClaudeExecutable } from "./claude-executable";
import { ClientNotInstalledError } from "./client-not-installed";

/**
 * Roqer's client for the locally installed Claude Code CLI.
 *
 * Claude Code owns the subscription credential exactly the way Codex owns the
 * ChatGPT one: it stores the OAuth tokens, refreshes them, and signs every
 * request. Roqer never sees, stores, or forwards a token — it starts the
 * binary, reads its status, and drives its sign-in flow.
 */

type JsonRecord = Record<string, unknown>;

const STATUS_TIMEOUT_MS = 20_000;
const LOGIN_URL_TIMEOUT_MS = 45_000;
const MAX_LOGIN_OUTPUT_LENGTH = 64 * 1024;
const LOGIN_FINISH_TIMEOUT_MS = 180_000;
/** How long a sign-in may wait in the browser before it is given up. */
const LOGIN_WAIT_TIMEOUT_MS = 10 * 60_000;
const MAX_LOGIN_CODE_LENGTH = 512;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `claude auth status` prints a JSON object and exits non-zero when signed
 * out, so the payload is extracted rather than gated on the exit code.
 */
function parseJsonObject(text: string): JsonRecord | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function planLabel(subscriptionType: string | undefined): string {
  if (!subscriptionType) return "Claude";
  return `${subscriptionType[0].toUpperCase()}${subscriptionType.slice(1)}`;
}

const EFFORT_DESCRIPTIONS: Partial<Record<ReasoningEffort, string>> = {
  low: "Cheapest. Good for small, well-specified edits.",
  medium: "Balanced for routine Studio work.",
  high: "Thorough inspection before changes.",
  xhigh: "Best for multi-step agentic work.",
  max: "Correctness over cost.",
};

/** What a run starts at when the user has not chosen, if the model offers it. */
const PREFERRED_DEFAULT_EFFORT: ReasoningEffort = "high";

/**
 * A model Claude Code offers without effort selection still needs one entry in
 * the catalog's effort list, because every catalog model declares one. The
 * planner does not pass `--effort` for it; this entry only fills the picker.
 */
const NO_EFFORT_SELECTION = {
  reasoningEffort: "medium" as const,
  description: "This model does not offer effort selection.",
};

/** The model a headless evaluation run uses when none is named. */
export const CLAUDE_DEFAULT_MODEL_ID = "opus";

/** Claude Code's own alias for "whatever it recommends"; its target is listed separately. */
const RECOMMENDED_ALIAS = "default";

/**
 * How long a model listing is reused. Listing starts a Claude Code process, and
 * the catalog is read before every run as well as by the picker; the set of
 * models an account can use does not change between two messages.
 */
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
const CONTROL_TIMEOUT_MS = 30_000;

/**
 * How long a signed-in status is reused.
 *
 * Every message used to start `claude auth status` three times in a row before
 * anything reached the model — to admit the run, inside the model listing, and
 * again in the planner — at about 300 ms a process. The account does not change
 * between those reads. Only a signed-in answer is kept: a signed-out or
 * unreadable one is read again every time, so signing in from a terminal is
 * noticed at once, and Roqer's own sign-in forgets the cached answer.
 */
const STATUS_CACHE_TTL_MS = 30_000;

/**
 * The arguments for a Claude Code process that is only asked about itself.
 * Nothing is sent to a model; the process is killed once it has answered.
 */
const INITIALIZE_ARGS = [
  "--print",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--tools", "",
  "--disable-slash-commands",
  "--setting-sources", "",
  "--strict-mcp-config",
];

type ClaudeModelListing = { catalog: ProviderModelCatalog; effortModels: ReadonlySet<string> };

/**
 * Turn Claude Code's `initialize` model list into Roqer's catalog.
 *
 * Model ids are Claude Code's own `--model` values — mostly aliases such as
 * `opus` — so a new model reaches the picker the day the user's Claude Code
 * offers it, with no Roqer release. The `default` alias is dropped in favour of
 * the entry it resolves to, which becomes the catalog default.
 */
export function parseClaudeModels(value: unknown): ClaudeModelListing {
  const entries = Array.isArray(value) ? value.filter(isRecord) : [];
  const recommended = entries.find((entry) => entry.value === RECOMMENDED_ALIAS);
  const models: ProviderModel[] = [];
  const effortModels = new Set<string>();
  let defaultModelId: string | null = null;

  for (const entry of entries) {
    if (typeof entry.value !== "string" || entry.value === "" || entry.value === RECOMMENDED_ALIAS) continue;
    if (models.some((model) => model.id === entry.value)) continue;
    const displayName = typeof entry.displayName === "string" && entry.displayName !== ""
      ? entry.displayName
      : entry.value;
    const efforts = entry.supportsEffort === true && Array.isArray(entry.supportedEffortLevels)
      ? entry.supportedEffortLevels.filter(isReasoningEffort)
      : [];
    const supportedReasoningEfforts = efforts.length > 0
      ? efforts.map((reasoningEffort) => ({
        reasoningEffort,
        ...(EFFORT_DESCRIPTIONS[reasoningEffort] ? { description: EFFORT_DESCRIPTIONS[reasoningEffort] } : {}),
      }))
      : [NO_EFFORT_SELECTION];
    if (efforts.length > 0) effortModels.add(entry.value);
    models.push({
      id: entry.value,
      displayName,
      ...(typeof entry.description === "string" && entry.description !== "" ? { description: entry.description } : {}),
      defaultReasoningEffort: efforts.includes(PREFERRED_DEFAULT_EFFORT)
        ? PREFERRED_DEFAULT_EFFORT
        : supportedReasoningEfforts[0].reasoningEffort,
      supportedReasoningEfforts,
    });
    if (defaultModelId === null && recommended !== undefined &&
      typeof entry.resolvedModel === "string" && entry.resolvedModel === recommended.resolvedModel) {
      defaultModelId = entry.value;
    }
  }

  return { catalog: { models, defaultModelId: defaultModelId ?? models[0]?.id ?? null }, effortModels };
}

export type ClaudeCodeClientOptions = {
  executable?: string;
  cwd?: string;
  /** Injectable for tests. Receives the argument list, without the binary. */
  spawnProcess?: (args: string[]) => ChildProcessWithoutNullStreams;
  /** Injectable for tests. */
  now?: () => number;
};

/** What a planner needs in order to start a Claude Code turn. */
export interface ClaudeLauncher {
  launch(args: string[]): Promise<ChildProcessWithoutNullStreams>;
}

type PendingLogin = {
  child: ChildProcessWithoutNullStreams;
  authUrl: string;
};

/**
 * The environment a Claude Code run starts with: the user's own, less what
 * must stay in Roqer, plus what keeps Roqer's tool calls whole.
 *
 * - The model provider never talks to the Roblox MCP directly, so the bridge
 *   secret stays in Roqer even when the server was configured by environment.
 * - A tool call is never moved to the background. Claude Code does that to an
 *   MCP call still running after two minutes when CLAUDE_AUTO_BACKGROUND_TASKS
 *   is set, handing the model a placeholder instead of the result. Roqer's
 *   calls are allowed to run that long (an approval waits on the user, a
 *   capture or a Blender job takes minutes), and a run whose call went to the
 *   background could end with the call still running.
 * - API credentials in the environment stay out. Claude Code prefers them to
 *   the subscription login, so with ANTHROPIC_API_KEY set `auth status`
 *   reports `api_key` even after a successful `--claudeai` sign-in, the row
 *   never connects, and a run would bill the key instead of the plan.
 *   CLAUDE_CODE_OAUTH_TOKEN (a `claude setup-token` token, often set for
 *   other tools) stays out too: with it `auth status` reports `oauth_token`,
 *   so the row showed the Console message, and Connect could not help since
 *   the token still came first. Without it Claude Code uses the login it
 *   stored, or asks for one.
 * - Roqer's tools are served on 127.0.0.1, so that address skips the user's
 *   proxy. Claude Code otherwise asks the proxy for it, cannot connect, and
 *   the run ends with "Claude Code did not load the Roqer tools."
 */
export function claudeChildEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...environment, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0" };
  delete child.ROBLOX_STUDIO_AUTH_TOKEN;
  delete child.ANTHROPIC_API_KEY;
  delete child.ANTHROPIC_AUTH_TOKEN;
  delete child.CLAUDE_CODE_OAUTH_TOKEN;
  skipProxyForLoopback(child);
  return child;
}

/** Add 127.0.0.1 to the hosts reached without a proxy, keeping the user's own. */
function skipProxyForLoopback(environment: NodeJS.ProcessEnv): void {
  // Windows names are not case-sensitive, so any spelling of the name counts.
  const names = Object.keys(environment).filter((name) => name.toLowerCase() === "no_proxy");
  // Claude Code reads one list: no_proxy, or NO_PROXY when that is empty.
  const list = [environment.no_proxy, environment.NO_PROXY, ...names.map((name) => environment[name])].find(Boolean) ?? "";
  const hosts = list.split(/[\s,]+/).filter(Boolean);
  // "*" already skips the proxy for everything.
  if (hosts.includes("*")) return;
  for (const name of names) delete environment[name];
  environment.NO_PROXY = environment.no_proxy = [...new Set([...hosts, "127.0.0.1"])].join(",");
}

export class ClaudeCodeClient implements ClaudeLauncher {
  private readonly executable?: string;
  private readonly cwd?: string;
  private readonly spawnProcess?: (args: string[]) => ChildProcessWithoutNullStreams;

  private readonly now: () => number;

  private pendingLogin: PendingLogin | null = null;
  private modelListing: { at: number; listing: ClaudeModelListing } | null = null;
  private statusCache: { at: number; status: ProviderStatus } | null = null;
  private statusRead: Promise<ProviderStatus> | null = null;
  /** Bumped whenever the account may have changed, so a read begun before that is never cached. */
  private statusGeneration = 0;

  constructor(options: ClaudeCodeClientOptions = {}) {
    this.executable = options.executable;
    this.cwd = options.cwd;
    this.spawnProcess = options.spawnProcess;
    this.now = options.now ?? Date.now;
  }

  async launch(args: string[]): Promise<ChildProcessWithoutNullStreams> {
    if (this.spawnProcess) return this.spawnProcess(args);

    const childEnvironment = claudeChildEnvironment(process.env);
    const executable = await resolveClaudeExecutable({ executable: this.executable });
    const child = spawn(executable, args, {
      cwd: this.cwd,
      env: childEnvironment,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        child.off("spawn", onSpawn);
        reject(error);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    return child;
  }

  /**
   * The account Claude Code is signed in with. Readers that arrive together
   * share one process, and a signed-in answer is reused briefly; see
   * `STATUS_CACHE_TTL_MS`.
   */
  getStatus(): Promise<ProviderStatus> {
    const cached = this.statusCache;
    if (cached !== null && this.now() - cached.at < STATUS_CACHE_TTL_MS) return Promise.resolve(cached.status);
    if (this.statusRead !== null) return this.statusRead;

    const generation = this.statusGeneration;
    const read: Promise<ProviderStatus> = this.readStatus()
      .then((status) => {
        if (generation === this.statusGeneration && status.kind === "signed-in") {
          this.statusCache = { at: this.now(), status };
        }
        return status;
      })
      .finally(() => {
        if (this.statusRead === read) this.statusRead = null;
      });
    this.statusRead = read;
    return read;
  }

  /** Forget the account state, because something that can change it just happened. */
  private forgetStatus(): void {
    this.statusGeneration += 1;
    this.statusCache = null;
    this.statusRead = null;
  }

  private async readStatus(): Promise<ProviderStatus> {
    let output: { stdout: string; stderr: string };
    try {
      output = await this.collect(["auth", "status", "--json"], STATUS_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof ClientNotInstalledError) {
        return { kind: "not-installed", message: "Claude Code was not found on this computer. Install it to use Claude." };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "unavailable", message: `Claude Code is unavailable: ${detail}` };
    }

    const parsed = parseJsonObject(output.stdout);
    if (!parsed || typeof parsed.loggedIn !== "boolean") {
      const detail = output.stderr.trim() || output.stdout.trim();
      return {
        kind: "unavailable",
        message: detail
          ? `Claude Code returned an unreadable status: ${detail.slice(0, 200)}`
          : "Claude Code returned an unreadable status.",
      };
    }

    if (!parsed.loggedIn) return { kind: "signed-out", message: "Connect your Claude subscription" };

    const email = typeof parsed.email === "string" && parsed.email !== "" ? parsed.email : undefined;
    const subscriptionType = typeof parsed.subscriptionType === "string" && parsed.subscriptionType !== ""
      ? parsed.subscriptionType
      : undefined;

    // Roqer's subscription provider never consumes API credentials. A Console
    // login is therefore treated as disconnected even though Claude Code can
    // use it for its own API-billed work; Connect starts the official
    // `--claudeai` flow and replaces it with a subscription session.
    if (parsed.authMethod !== "claude.ai") {
      return {
        kind: "signed-out",
        message: "Claude Code is using Anthropic Console credentials. Connect your Claude subscription to use it in Roqer.",
      };
    }

    return {
      kind: "signed-in",
      message: `${planLabel(subscriptionType)} connected through Claude Code`,
      ...(email ? { email } : {}),
      ...(subscriptionType ? { planType: subscriptionType } : {}),
    };
  }

  /**
   * Start the subscription sign-in and return the authorization URL the CLI
   * printed. `claude auth login` opens the browser itself, at an address that
   * returns to its local callback; the one it prints is the fallback, whose
   * page shows a code to paste instead, so it is for when the browser did not
   * open and should not be opened as well.
   *
   * The child is kept alive until the sign-in ends: the browser reaches the
   * callback and the CLI exits by itself (`waitForLogin` notices), or the user
   * pastes the code, which `submitLoginCode` writes to its stdin.
   */
  async beginLogin(): Promise<{ authUrl: string }> {
    this.cancelLogin();
    // A different account may be about to sign in, with a different plan.
    this.modelListing = null;
    this.forgetStatus();
    const child = await this.launch(["auth", "login", "--claudeai"]);

    const authUrl = await new Promise<string>((resolve, reject) => {
      let seen = "";
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error("Claude Code did not return a sign-in address in time."));
      }, LOGIN_URL_TIMEOUT_MS);

      const finish = (error: Error | null, url?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
        if (error) {
          child.kill();
          reject(error);
        } else {
          resolve(url!);
        }
      };

      // Pipes can split anywhere, including inside the URL. Wait for a printed
      // delimiter before accepting it; the prompt itself need not end in a newline.
      const onData = (chunk: Buffer | string) => {
        seen += chunk.toString();
        if (seen.length > MAX_LOGIN_OUTPUT_LENGTH) {
          finish(new Error("Claude Code returned too much sign-in output."));
          return;
        }
        const match = /https:\/\/[^\s"']+(?=[\s"'])/.exec(seen);
        if (match) finish(null, match[0]);
      };
      const onExit = () => finish(new Error("Claude Code exited before sign-in started."));
      const onError = (error: Error) => finish(error);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });

    this.pendingLogin = { child, authUrl };
    return { authUrl };
  }

  /**
   * Finish a sign-in by handing Claude Code the code from the callback page.
   * Success is confirmed by re-reading the account, never by the exit code
   * alone.
   */
  async submitLoginCode(code: string): Promise<ProviderLoginResult> {
    const login = this.pendingLogin;
    if (!login) return { ok: false, message: "No Claude sign-in is waiting for a code." };

    const trimmed = code.trim();
    if (trimmed === "" || trimmed.length > MAX_LOGIN_CODE_LENGTH || /[\r\n]/.test(trimmed)) {
      return { ok: false, message: "That does not look like a Claude authorization code." };
    }

    try {
      login.child.stdin.write(`${trimmed}\n`);
    } catch {
      this.cancelLogin();
      return { ok: false, message: "Claude Code stopped accepting the sign-in code." };
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        login.child.kill();
        resolve();
      }, LOGIN_FINISH_TIMEOUT_MS);
      login.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.pendingLogin = null;

    // Confirmed by a fresh read: an answer from before the code was accepted
    // says nothing about whether it was.
    this.forgetStatus();
    const status = await this.getStatus();
    if (status.kind === "signed-in") return { ok: true, message: status.message };
    return { ok: false, message: "Claude Code did not accept that code. Try connecting again." };
  }

  /**
   * Wait for the pending sign-in to end, however it ends, and report whether
   * the account is now signed in. The Claude Code process exits once the
   * browser has reached its callback, so the row can connect then instead of
   * on its next status check.
   */
  async waitForLogin(timeoutMs = LOGIN_WAIT_TIMEOUT_MS): Promise<ProviderLoginResult> {
    const login = this.pendingLogin;
    if (!login) {
      const status = await this.getStatus();
      return status.kind === "signed-in" ? { ok: true, message: status.message } : { ok: false, message: "No Claude sign-in is waiting." };
    }
    const ended = await new Promise<boolean>((resolve) => {
      if (login.child.exitCode !== null || (login.child.signalCode ?? null) !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        login.child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      login.child.once("exit", onExit);
    });
    if (!ended) {
      if (this.pendingLogin === login) this.cancelLogin();
      return { ok: false, message: "The Claude sign-in was not finished in time. Choose Connect to try again." };
    }
    if (this.pendingLogin === login) this.pendingLogin = null;
    // Confirmed by a fresh read, never by the exit alone.
    this.forgetStatus();
    const status = await this.getStatus();
    if (status.kind === "signed-in") return { ok: true, message: status.message };
    return { ok: false, message: "The Claude sign-in did not finish. Choose Connect to try again." };
  }

  /**
   * Sign Claude Code out with `claude auth logout`. Claude Code keeps one
   * sign-in for the user's account on this computer, so this signs out every
   * Claude Code they run, not only Roqer's. Success is confirmed by a fresh
   * status read, never by the exit code alone.
   */
  async logout(): Promise<ProviderLoginResult> {
    this.cancelLogin();
    this.modelListing = null;
    this.forgetStatus();
    try {
      await this.collect(["auth", "logout"], STATUS_TIMEOUT_MS);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Claude Code could not sign out: ${detail}` };
    } finally {
      // Whatever the process did, the account may have changed.
      this.forgetStatus();
    }
    const status = await this.getStatus();
    if (status.kind === "signed-out") return { ok: true, message: "Signed out of Claude Code." };
    if (status.kind === "signed-in") return { ok: false, message: "Claude Code is still signed in." };
    return { ok: false, message: `Roqer could not confirm the sign-out. ${status.message}` };
  }

  /** The printed fallback address of the sign-in in progress, if one is. */
  pendingLoginUrl(): string | null {
    return this.pendingLogin?.authUrl ?? null;
  }

  cancelLogin(): void {
    if (!this.pendingLogin) return;
    const { child } = this.pendingLogin;
    this.pendingLogin = null;
    child.stdin.end();
    child.kill();
  }

  async listModels(): Promise<ProviderModelCatalog> {
    const status = await this.getStatus();
    if (status.kind !== "signed-in") {
      this.modelListing = null;
      return { models: [], defaultModelId: null, message: status.message };
    }
    const cached = this.modelListing;
    if (cached && this.now() - cached.at < MODEL_CATALOG_TTL_MS) return cached.listing.catalog;

    const listing = parseClaudeModels(await this.readInitializeModels());
    if (listing.catalog.models.length === 0) {
      return { models: [], defaultModelId: null, message: "Claude Code did not list any models for this account." };
    }
    this.modelListing = { at: this.now(), listing };
    return listing.catalog;
  }

  /**
   * Whether `--effort` may be passed for this model, from the latest listing.
   * A model the listing did not mark as effort-capable gets no flag: passing it
   * to one that does not take it is an error, and leaving it off only means
   * Claude Code's own default.
   */
  modelSupportsEffort(modelId: string): boolean {
    return this.modelListing?.listing.effortModels.has(modelId) ?? false;
  }

  close(): void {
    this.cancelLogin();
  }

  /**
   * Ask a Claude Code process which models this account may use.
   *
   * The stream-json `initialize` control request answers with the same list the
   * CLI's own model picker shows, resolved for the signed-in plan. No model is
   * called.
   */
  private async readInitializeModels(): Promise<unknown> {
    const response = await this.control("models", [{ subtype: "initialize" }], {
      timeout: "Claude Code did not list its models in time.",
      exited: "Claude Code exited before listing its models.",
      refused: "Claude Code refused to list its models.",
    });
    return response.models;
  }

  /**
   * The data behind Claude Code's `/usage`: the claude.ai plan's five-hour and
   * weekly windows. No model is called, and the scan of local transcripts that
   * only `/usage` itself shows is skipped.
   *
   * `get_usage` is marked experimental in Claude Code's SDK and may be renamed
   * or reshaped. Roqer uses it until a stable way exists; a Claude Code that
   * refuses it, or answers in a shape the reader does not know, just leaves the
   * meter empty.
   */
  async readUsage(): Promise<unknown> {
    // Sent after `initialize`, as Claude Code's own SDK always does.
    return this.control("usage", [{ subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true }], {
      timeout: "Claude Code did not report its usage in time.",
      exited: "Claude Code exited before reporting its usage.",
      refused: "Claude Code did not report its usage.",
    });
  }

  /**
   * Send stream-json control requests to a short-lived Claude Code process and
   * return the answer to the last one. The process is stopped either way.
   */
  private async control(
    purpose: string,
    requests: readonly JsonRecord[],
    errors: { timeout: string; exited: string; refused: string },
  ): Promise<JsonRecord> {
    const child = await this.launch(INITIALIZE_ARGS);
    const requestIds = requests.map((_, index) => `roqer-${purpose}-${this.now()}-${index}`);
    const awaited = requestIds[requestIds.length - 1];
    try {
      return await new Promise<JsonRecord>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(errors.timeout)), CONTROL_TIMEOUT_MS);
        const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        let settled = false;
        let stderr = "";
        const finish = (error: Error | null, response?: JsonRecord) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          lines.close();
          if (error) reject(error);
          else resolve(response ?? {});
        };
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-500); });
        lines.on("error", (error) => finish(error));
        child.once("error", (error) => finish(error));
        lines.once("close", () => {
          const detail = stderr.trim();
          finish(new Error(`${errors.exited}${detail ? ` ${detail}` : ""}`));
        });
        lines.on("line", (line) => {
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (!isRecord(message) || message.type !== "control_response" || !isRecord(message.response)) return;
          const response = message.response;
          if (response.request_id !== awaited) return;
          if (response.subtype !== "success" || !isRecord(response.response)) {
            finish(new Error(typeof response.error === "string" ? response.error : errors.refused));
            return;
          }
          finish(null, response.response);
        });
        requests.forEach((request, index) => {
          child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestIds[index], request })}\n`);
        });
      });
    } finally {
      child.stdin.end();
      child.kill();
    }
  }

  /** Run a short-lived command and collect everything it wrote. */
  private async collect(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
    const child = await this.launch(args);
    child.stdin.end();
    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`\`claude ${args[0]}\` timed out.`));
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr });
      });
    });
  }
}

/** The first Claude Code release Roqer has seen take `--thinking-display`. */
export const CLAUDE_THINKING_DISPLAY_VERSION = "2.1.325";

/**
 * Whether a Claude Code of this version takes `--thinking-display`. The flag
 * is hidden from its help, and an older client would refuse the whole run over
 * an option it does not know, so an unknown or older version goes without it.
 */
export function claudeTakesThinkingDisplay(version: string | null): boolean {
  if (version === null) return false;
  const parts = (text: string) => text.split(".").map((part) => Number.parseInt(part, 10));
  const have = parts(version);
  const need = parts(CLAUDE_THINKING_DISPLAY_VERSION);
  if (have.length < 3 || have.some((part) => !Number.isSafeInteger(part))) return false;
  for (let index = 0; index < need.length; index += 1) {
    if (have[index] !== need[index]) return have[index] > need[index];
  }
  return true;
}
