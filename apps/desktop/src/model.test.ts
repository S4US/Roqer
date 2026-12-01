import assert from "node:assert/strict";
import test from "node:test";
import { enabledProviderOr, isEnabledProvider, isProviderId } from "../shared/provider";
import {
  appendMessage,
  modelPreference,
  selectedModelId,
  chatStudioInstanceId,
  chatStudioTarget,
  chatsByActivity,
  createChat,
  createInitialWorkspace,
  createProject,
  deleteChat,
  deleteProject,
  normalizeWorkspace,
  projectInstructions,
  renameChat,
  renameProject,
  setProjectInstructions,
  setChatStudioInstance,
  withdrawMessage,
  rewindChat,
  rewindableMessage,
  setChatCompaction,
  setChatUnread,
  chatReasoningEffort,
  setChatReasoningEffort,
  chatModel,
  setChatModel,
  setDefaultReasoningEffort,
} from "./model";

test("Ctrl+Enter sends unless the user turned it off, and a saved choice is kept", () => {
  assert.equal(createInitialWorkspace().preferences.ctrlEnterToSend, true);
  const saved = JSON.parse(JSON.stringify(createInitialWorkspace()));
  delete saved.preferences.ctrlEnterToSend;
  assert.equal(normalizeWorkspace(saved).preferences.ctrlEnterToSend, true, "a workspace from before the switch sends as it did");
  saved.preferences.ctrlEnterToSend = false;
  assert.equal(normalizeWorkspace(saved).preferences.ctrlEnterToSend, false);
});

test("a chat's reasoning effort is its own: choosing one in a chat never changes another", () => {
  // Two chats in two projects, both from before efforts were kept per chat.
  let state = createChat(createInitialWorkspace());
  const firstProject = state.selectedProjectId;
  const first = state.selectedChatId!;
  state = createChat(createProject(state, "BID OR BOOM!"));
  const secondProject = state.selectedProjectId;
  const second = state.selectedChatId!;
  assert.notEqual(firstProject, secondProject);
  assert.equal(chatReasoningEffort(state, firstProject, first), "medium");
  assert.equal(chatReasoningEffort(state, secondProject, second), "medium");

  state = setChatReasoningEffort(state, firstProject, first, "xhigh");
  assert.equal(chatReasoningEffort(state, firstProject, first), "xhigh");
  assert.equal(chatReasoningEffort(state, secondProject, second), "medium");

  state = setChatReasoningEffort(state, secondProject, second, "low");
  assert.equal(chatReasoningEffort(state, firstProject, first), "xhigh");
  assert.equal(chatReasoningEffort(state, secondProject, second), "low");

  // The last choice is what a new chat starts with, and starting one moves nobody.
  state = createChat(state);
  assert.equal(chatReasoningEffort(state, state.selectedProjectId, state.selectedChatId), "low");
  assert.equal(chatReasoningEffort(state, firstProject, first), "xhigh");
});

test("changing the default effort keeps every existing chat on the effort it was using", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  state = setDefaultReasoningEffort(state, "high");
  assert.equal(state.preferences.reasoningEffort, "high");
  assert.equal(chatReasoningEffort(state, projectId, chatId), "medium");
  // No change, no rewrite.
  assert.equal(setDefaultReasoningEffort(state, "high"), state);
  // With no chat open only the default moves.
  const draft = setChatReasoningEffort(state, projectId, null, "max");
  assert.equal(draft.preferences.reasoningEffort, "max");
  assert.equal(chatReasoningEffort(draft, projectId, chatId), "medium");
});

test("a chat's reasoning effort survives being written to disk and read back, and junk is dropped", () => {
  const base = createChat(createInitialWorkspace());
  const projectId = base.selectedProjectId;
  const chatId = base.selectedChatId!;
  const saved = JSON.parse(JSON.stringify(setChatReasoningEffort(base, projectId, chatId, "max")));
  assert.equal(chatReasoningEffort(normalizeWorkspace(saved), projectId, chatId), "max");
  saved.projects[0].chats[0].reasoningEffort = "ludicrous";
  saved.preferences.reasoningEffort = "low";
  const restored = normalizeWorkspace(saved);
  assert.equal(restored.projects[0].chats[0].reasoningEffort, undefined);
  assert.equal(chatReasoningEffort(restored, projectId, chatId), "low");
});

test("a chat's model is its own: choosing one in a chat never changes another's", () => {
  let state = createChat(createInitialWorkspace());
  const firstProject = state.selectedProjectId;
  const first = state.selectedChatId!;
  state = createChat(createProject(state, "BID OR BOOM!"));
  const secondProject = state.selectedProjectId;
  const second = state.selectedChatId!;
  const before = chatModel(state, firstProject, first);
  assert.deepEqual(chatModel(state, secondProject, second), before);

  state = setChatModel(state, secondProject, second, "chatgpt", "gpt-6.2-astra");
  assert.deepEqual(chatModel(state, secondProject, second), { provider: "chatgpt", modelId: "gpt-6.2-astra" });
  assert.deepEqual(chatModel(state, firstProject, first), before, "the other chat keeps what it was using");

  state = setChatModel(state, firstProject, first, "claude", "opus");
  assert.deepEqual(chatModel(state, firstProject, first), { provider: "claude", modelId: "opus" });
  assert.deepEqual(chatModel(state, secondProject, second), { provider: "chatgpt", modelId: "gpt-6.2-astra" });

  // The last choice is what a new chat starts with, and starting one moves nobody.
  state = createChat(state);
  assert.deepEqual(chatModel(state, state.selectedProjectId, state.selectedChatId), { provider: "claude", modelId: "opus" });
  assert.deepEqual(chatModel(state, secondProject, second), { provider: "chatgpt", modelId: "gpt-6.2-astra" });
});

test("a chat's model survives a save, and a provider that can no longer run is dropped", () => {
  const base = createChat(createInitialWorkspace());
  const projectId = base.selectedProjectId;
  const chatId = base.selectedChatId!;
  const saved = JSON.parse(JSON.stringify(setChatModel(base, projectId, chatId, "chatgpt", "gpt-6.2-astra")));
  assert.deepEqual(chatModel(normalizeWorkspace(saved), projectId, chatId), { provider: "chatgpt", modelId: "gpt-6.2-astra" });
  saved.projects[0].chats[0].model = { provider: "retired-vendor", modelId: "x" };
  const restored = normalizeWorkspace(saved);
  assert.equal(restored.projects[0].chats[0].model, undefined);
  assert.deepEqual(chatModel(restored, projectId, chatId), { provider: restored.preferences.provider, modelId: selectedModelId(restored.preferences, restored.preferences.provider) });
});

test("a chat can be taken back to its last prompt, which leaves with everything after it", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  const say = (id: string, role: "user" | "assistant", text: string, note = false) => {
    state = appendMessage(state, projectId, chatId, { id, role, text, createdAt: "2026-01-01T00:00:00.000Z", ...(note ? { note: true } : {}) });
  };
  const chat = () => state.projects.find((project) => project.id === projectId)!.chats.find((entry) => entry.id === chatId)!;
  assert.equal(rewindableMessage(chat()), undefined, "an empty chat has nothing to take back");

  say("m1", "user", "Build a shop");
  say("m2", "assistant", "Done.");
  say("m3", "user", "Make it blue");
  say("m4", "user", "and bigger", true);
  say("m5", "assistant", "It is blue.");
  assert.equal(rewindableMessage(chat())?.id, "m3", "the last prompt, not the note sent while it ran");

  // Only that prompt can be taken out.
  assert.deepEqual(rewindChat(state, projectId, chatId, "m1").projects, state.projects);
  assert.deepEqual(rewindChat(state, projectId, chatId, "m5").projects, state.projects);

  state = rewindChat(state, projectId, chatId, "m3");
  assert.deepEqual(chat().messages.map((message) => message.id), ["m1", "m2"]);
  assert.equal(rewindableMessage(chat())?.id, "m1");

  // A prompt a compact folded into its record stays where it is.
  state = setChatCompaction(state, projectId, chatId, { folded: 2, summary: "Built a shop." });
  assert.equal(rewindableMessage(chat()), undefined);
  assert.deepEqual(rewindChat(state, projectId, chatId, "m1").projects, state.projects);
  say("m6", "user", "Add a door");
  assert.equal(rewindableMessage(chat())?.id, "m6");
});

test("taking back a chat's only prompt gives the chat its untitled name again, unless it was named", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  const chat = () => state.projects.find((project) => project.id === projectId)!.chats.find((entry) => entry.id === chatId)!;
  const untitled = chat().title;
  state = appendMessage(state, projectId, chatId, { id: "m1", role: "user", text: "Build a shop", createdAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(chat().title, "Build a shop");
  assert.equal(rewindChat(state, projectId, chatId, "m1").projects.find((project) => project.id === projectId)!.chats[0].title, untitled);
  state = renameChat(state, projectId, chatId, "Shop");
  state = rewindChat(state, projectId, chatId, "m1");
  assert.equal(chat().title, "Shop");
  assert.equal(chat().messages.length, 0);
});

test("a chat is marked unread and read again, and the mark survives a save", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  const chat = (from = state) => from.projects.find((project) => project.id === projectId)!.chats.find((entry) => entry.id === chatId)!;
  assert.equal(chat().unread, undefined);
  assert.equal(setChatUnread(state, projectId, chatId, false), state, "already read: the same state");

  state = setChatUnread(state, projectId, chatId, true);
  assert.equal(chat().unread, true);
  assert.equal(setChatUnread(state, projectId, chatId, true), state, "already unread: the same state");
  assert.equal(chat(normalizeWorkspace(JSON.parse(JSON.stringify(state)))).unread, true);

  state = setChatUnread(state, projectId, chatId, false);
  assert.equal("unread" in chat(), false, "a read chat carries no mark at all");
  assert.equal(setChatUnread(state, projectId, "no-such-chat", true), state);

  // Anything but true in a saved file is not a mark.
  const saved = JSON.parse(JSON.stringify(state));
  saved.projects[0].chats[0].unread = "yes";
  assert.equal(chat(normalizeWorkspace(saved)).unread, undefined);
});

test("a new workspace contains no invented projects, chats, or messages", () => {
  const state = createInitialWorkspace();
  assert.equal(state.projects.length, 1);
  assert.deepEqual(state.projects[0].chats, []);
  assert.equal(state.selectedChatId, null);
  assert.equal(state.selectedProjectId, state.projects[0].id);
  assert.equal(state.projects[0].name, "Default");
});

test("a first launch starts unattended, which is what the app is for", () => {
  assert.equal(createInitialWorkspace().preferences.approvalMode, "Full auto");

  // A stored workspace whose mode is unreadable lands on the same default
  // rather than on a second, quieter one nobody chose.
  const repaired = normalizeWorkspace({
    ...createInitialWorkspace(),
    preferences: { approvalMode: "Supervise" },
  });
  assert.equal(repaired.preferences.approvalMode, "Full auto");
});

/** A workspace as older builds wrote it to disk, with the seeded content. */
function legacySeededWorkspace() {
  const now = new Date().toISOString();
  const chat = (id: string, messages: Array<{ id: string; role: "user" | "assistant"; text: string }> = []) => ({
    id, title: id, createdAt: now, updatedAt: now,
    messages: messages.map((message) => ({ ...message, createdAt: now })),
  });
  return {
    schemaVersion: 1,
    selectedProjectId: "coffee-run",
    selectedChatId: "fireball",
    projects: [
      {
        id: "coffee-run", name: "COFFEE-RUN", createdAt: now, updatedAt: now,
        chats: [
          chat("fireball", [
            { id: "message-fireball-request", role: "user" as const, text: "Make the Fireball tool shoot a projectile." },
            { id: "message-fireball-result", role: "assistant" as const, text: "I updated the fireball." },
          ]),
          chat("shop-ui"),
          chat("daily-login"),
        ],
      },
      { id: "tycoon-v2", name: "TYCOON-V2", createdAt: now, updatedAt: now, chats: [chat("dropper"), chat("rebirth")] },
      { id: "default", name: "DEFAULT", createdAt: now, updatedAt: now, chats: [] },
    ],
    preferences: { theme: "light", approvalMode: "Ask first", autoPlaytest: true, mcpEndpoint: "http://127.0.0.1:58741" },
  };
}

test("a chat remembers its own place, and the next chat inherits it", () => {
  const base = createChat(createChat(createInitialWorkspace()));
  const projectId = base.selectedProjectId;
  const [second, first] = base.projects[0].chats;

  const chosen = setChatStudioInstance(base, projectId, first.id, "place:1");
  assert.equal(chatStudioInstanceId(chosen, projectId, first.id), "place:1");
  // A chat that was never pointed anywhere follows the last choice made, so
  // starting a new chat about the same game does not mean re-picking.
  assert.equal(chatStudioInstanceId(chosen, projectId, second.id), "place:1");

  // Pointing another chat elsewhere leaves the first one alone.
  const split = setChatStudioInstance(chosen, projectId, second.id, "place:2");
  assert.equal(chatStudioInstanceId(split, projectId, first.id), "place:1");
  assert.equal(chatStudioInstanceId(split, projectId, second.id), "place:2");

  // Clearing asks for the automatic behaviour again, for this chat and for the
  // ones started after it, without disturbing chats that chose for themselves.
  const cleared = setChatStudioInstance(split, projectId, second.id, null);
  assert.equal(chatStudioInstanceId(cleared, projectId, second.id), null);
  assert.equal(cleared.preferences.studioInstanceId, null);
  assert.equal(chatStudioInstanceId(cleared, projectId, first.id), "place:1");
});

test("a chat that changed a place is pinned to it, and only the user moves it", () => {
  const base = createChat(createInitialWorkspace());
  const projectId = base.selectedProjectId;
  const chatId = base.selectedChatId!;
  // Nothing changed yet: the chat follows the last place picked, and may fall back.
  const picked = setChatStudioInstance(base, projectId, null, "place:2");
  assert.deepEqual(chatStudioTarget(picked, projectId, chatId), { instanceId: "place:2", pinned: false });

  const worked = appendMessage(picked, projectId, chatId, {
    id: "m1", role: "assistant", text: "Built the forest.", createdAt: "2026-09-29T13:36:28.322Z",
    run: {
      schemaVersion: 1, runId: "run-1", planner: "claude-code", approvalMode: "Full auto", outcome: "completed",
      startedAt: "2026-09-29T13:24:43.230Z", finishedAt: "2026-09-29T13:36:28.250Z", toolCalls: [], evidence: [], failures: [],
      changes: [
        { id: "a", kind: "asset", target: "rbxassetid://1", summary: "Uploaded" },
        { id: "c", kind: "instance", target: "game.Workspace.SnowForest", instanceId: "place:1", summary: "Built" },
      ],
    },
  });
  // The last place picked elsewhere does not move a chat that already worked in one.
  assert.deepEqual(chatStudioTarget(worked, projectId, chatId), { instanceId: "place:1", pinned: true });
  // The user picking a place for this chat does.
  const moved = setChatStudioInstance(worked, projectId, chatId, "place:3");
  assert.deepEqual(chatStudioTarget(moved, projectId, chatId), { instanceId: "place:3", pinned: true });
});

test("a place chosen with no chat open is still remembered for the next one", () => {
  const base = createInitialWorkspace();
  const chosen = setChatStudioInstance(base, base.selectedProjectId, null, "place:1");
  assert.equal(chosen.preferences.studioInstanceId, "place:1");
  assert.equal(chatStudioInstanceId(chosen, base.selectedProjectId, null), "place:1");
});

test("a chat's place survives being written to disk and read back", () => {
  const base = createChat(createInitialWorkspace());
  const chatId = base.projects[0].chats[0].id;
  const saved = JSON.parse(JSON.stringify(
    setChatStudioInstance(base, base.selectedProjectId, chatId, "place:1"),
  ));
  assert.equal(chatStudioInstanceId(normalizeWorkspace(saved), base.selectedProjectId, chatId), "place:1");
});

test("previously persisted seeded chats are removed on load", () => {
  const normalized = normalizeWorkspace(legacySeededWorkspace());
  assert.deepEqual(normalized.projects.map((project) => project.id), ["default"]);
  assert.equal(normalized.selectedProjectId, "default");
  assert.equal(normalized.selectedChatId, null);
});

test("a real chat inside a seeded project keeps both the chat and the project", () => {
  const legacy = legacySeededWorkspace();
  legacy.projects[0].chats.push({
    id: "chat-mine", title: "My own work", createdAt: legacy.projects[0].createdAt, updatedAt: legacy.projects[0].updatedAt,
    messages: [{ id: "message-mine", role: "user" as const, text: "Inspect this place", createdAt: legacy.projects[0].createdAt }],
  });

  const normalized = normalizeWorkspace(legacy);
  const coffeeRun = normalized.projects.find((project) => project.id === "coffee-run");
  assert.ok(coffeeRun, "a project holding real work must survive");
  assert.deepEqual(coffeeRun.chats.map((chat) => chat.id), ["chat-mine"]);
});

test("a seeded chat the user replied in is kept", () => {
  const legacy = legacySeededWorkspace();
  legacy.projects[0].chats[0].messages.push({
    id: "message-mine", role: "user" as const, text: "Actually, do it differently", createdAt: legacy.projects[0].createdAt,
  });

  const normalized = normalizeWorkspace(legacy);
  const fireball = normalized.projects.find((project) => project.id === "coffee-run")?.chats[0];
  assert.equal(fireball?.id, "fireball");
  assert.equal(fireball?.messages.length, 3);
});

test("normalization repairs an invalid selection", () => {
  const state = createInitialWorkspace("dark");
  const normalized = normalizeWorkspace({ ...state, selectedProjectId: "missing", selectedChatId: "missing" });
  assert.equal(normalized.selectedProjectId, state.projects[0].id);
  assert.equal(normalized.selectedChatId, null, "an empty project has no chat to select");
  assert.equal(normalized.preferences.theme, "dark");
});

test("version 1 preferences migrate without losing workspace data", () => {
  const current = createChat(createInitialWorkspace("dark"));
  const legacy = {
    ...current,
    schemaVersion: 1,
    preferences: {
      theme: current.preferences.theme,
      approvalMode: current.preferences.approvalMode,
      autoPlaytest: current.preferences.autoPlaytest,
      mcpEndpoint: current.preferences.mcpEndpoint,
    },
  };

  const migrated = normalizeWorkspace(legacy);
  assert.equal(migrated.schemaVersion, 3);
  assert.equal(migrated.projects[0].chats.length, 1);
  assert.equal(migrated.preferences.chatGptModelId, null);
  assert.equal(migrated.preferences.reasoningEffort, "medium");
});

test("version 2 preferences keep the vendor models", () => {
  const current = createChat(createInitialWorkspace("dark"));
  const version2 = {
    ...current,
    schemaVersion: 2,
    preferences: {
      theme: current.preferences.theme,
      approvalMode: current.preferences.approvalMode,
      autoPlaytest: current.preferences.autoPlaytest,
      mcpEndpoint: current.preferences.mcpEndpoint,
      provider: "claude",
      chatGptModelId: "gpt-5.6-luna",
      claudeModelId: "claude-opus-5",
      reasoningEffort: "high",
    },
  };

  const migrated = normalizeWorkspace(version2);
  assert.equal(migrated.schemaVersion, 3);
  assert.equal(migrated.preferences.provider, "claude");
  assert.equal(migrated.preferences.chatGptModelId, "gpt-5.6-luna");
  assert.equal(migrated.preferences.claudeModelId, "claude-opus-5");
  assert.equal(migrated.preferences.reasoningEffort, "high");
  // Saved before Antigravity was offered: none chosen, nothing else disturbed.
  assert.equal(migrated.preferences.antigravityModelId, null);
});

test("an Antigravity model choice is kept apart from the other providers'", () => {
  const workspace = createInitialWorkspace();
  const saved = normalizeWorkspace({
    ...workspace,
    preferences: { ...workspace.preferences, provider: "antigravity", antigravityModelId: "gemini-3.8-flash-high", claudeModelId: "opus" },
  });
  assert.equal(saved.preferences.provider, "antigravity");
  assert.equal(selectedModelId(saved.preferences, "antigravity"), "gemini-3.8-flash-high");
  assert.equal(selectedModelId(saved.preferences, "claude"), "opus");
  assert.deepEqual(modelPreference("antigravity", "gemini-3.1-pro-high"), { antigravityModelId: "gemini-3.1-pro-high" });
});

test("a dismissed community invite stays dismissed, and an older workspace has not seen it", () => {
  const workspace = createInitialWorkspace();
  assert.equal(workspace.preferences.communityInviteDismissed, false);
  const dismissed = normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, communityInviteDismissed: true } });
  assert.equal(dismissed.preferences.communityInviteDismissed, true);
  const older: Partial<typeof workspace.preferences> = { ...workspace.preferences };
  delete older.communityInviteDismissed;
  assert.equal(normalizeWorkspace({ ...workspace, preferences: older }).preferences.communityInviteDismissed, false);
  assert.equal(normalizeWorkspace({ ...workspace, preferences: { ...older, communityInviteDismissed: "yes" } }).preferences.communityInviteDismissed, false);
});

test("every provider is offered and the retired hosted gateway moves to the default", () => {
  assert.equal(isProviderId("claude"), true);
  assert.equal(isEnabledProvider("claude"), true);
  assert.equal(isEnabledProvider("chatgpt"), true);
  assert.equal(isEnabledProvider("antigravity"), true);
  // The retired hosted gateway is no longer a provider at all.
  assert.equal(isProviderId("workbench"), false);
  assert.equal(isEnabledProvider("workbench"), false);
  assert.equal(enabledProviderOr("chatgpt"), "chatgpt");
  assert.equal(enabledProviderOr("nonsense"), "chatgpt");
  assert.equal(enabledProviderOr("workbench"), "chatgpt");
});

test("normalization drops malformed persisted messages and keeps the rest", () => {
  const withChat = createChat(createInitialWorkspace());
  const chatId = withChat.selectedChatId!;
  const populated = appendMessage(withChat, withChat.selectedProjectId, chatId, {
    id: "message-good",
    role: "user",
    text: "Inspect this project",
    createdAt: new Date().toISOString(),
  });

  const damaged = structuredClone(populated) as unknown as Record<string, unknown>;
  const projects = damaged.projects as Array<{ chats: Array<{ messages: unknown[] }> }>;
  projects[0].chats[0].messages.push({ role: "assistant" });

  const normalized = normalizeWorkspace(damaged, "dark");
  const messages = normalized.projects[0].chats[0].messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, "message-good");
});

test("an image attachment keeps its preview, and an unbounded one is not saved", () => {
  const withChat = createChat(createInitialWorkspace());
  const chatId = withChat.selectedChatId!;
  const preview = `data:image/jpeg;base64,${"A".repeat(64)}`;
  const attachment = { id: "asset-1", name: "shot.png", size: 4_096, addedAt: new Date().toISOString() };
  const populated = appendMessage(withChat, withChat.selectedProjectId, chatId, {
    id: "message-image",
    role: "user",
    text: "Why does this look wrong?",
    createdAt: new Date().toISOString(),
    attachments: [{ ...attachment, mediaType: "image/png", thumbnailDataUrl: preview }],
  });

  const kept = normalizeWorkspace(structuredClone(populated) as unknown as Record<string, unknown>);
  assert.deepEqual(kept.projects[0].chats[0].messages[0].attachments?.[0].thumbnailDataUrl, preview);

  // The preview is the only part of an attachment that outlives the run, so a
  // record that exceeds the bound is treated as damaged rather than persisted.
  const oversized = structuredClone(populated) as unknown as Record<string, unknown>;
  const projects = oversized.projects as Array<{ chats: Array<{ messages: Array<{ attachments: Array<{ thumbnailDataUrl: string }> }> }> }>;
  projects[0].chats[0].messages[0].attachments[0].thumbnailDataUrl = `data:image/jpeg;base64,${"A".repeat(200_000)}`;
  assert.equal(normalizeWorkspace(oversized).projects[0].chats[0].messages.length, 0);

  // A preview that is not an image data URL cannot be rendered, and a saved
  // record is not the place to discover that.
  const forged = structuredClone(populated) as unknown as Record<string, unknown>;
  const forgedProjects = forged.projects as typeof projects;
  forgedProjects[0].chats[0].messages[0].attachments[0].thumbnailDataUrl = "javascript:alert(1)";
  assert.equal(normalizeWorkspace(forged).projects[0].chats[0].messages.length, 0);
});

test("creating a project and chat selects both", () => {
  const withProject = createProject(createInitialWorkspace(), "new game");
  assert.equal(withProject.projects.at(-1)?.name, "new game");
  assert.equal(withProject.selectedChatId, null);

  const withChat = createChat(withProject);
  assert.equal(withChat.projects.at(-1)?.chats.length, 1);
  assert.equal(withChat.selectedChatId, withChat.projects.at(-1)?.chats[0].id);
});

test("the first user message becomes the chat title", () => {
  const withChat = createChat(createInitialWorkspace(), "default");
  const updated = appendMessage(withChat, "default", withChat.selectedChatId!, {
    id: "message-test",
    role: "user",
    text: "Build a polished obby checkpoint system with effects",
    createdAt: new Date().toISOString(),
  });
  const chat = updated.projects.find((project) => project.id === "default")?.chats[0];
  assert.equal(chat?.title, "Build a polished obby checkpoint system with eff");
  assert.equal(chat?.messages.length, 1);
});

test("a title the user typed survives the first message", () => {
  const withChat = createChat(createInitialWorkspace(), "default");
  const chatId = withChat.selectedChatId!;
  const named = renameChat(withChat, "default", chatId, "  Checkpoint work  ");
  const updated = appendMessage(named, "default", chatId, {
    id: "message-test",
    role: "user",
    text: "Build a polished obby checkpoint system with effects",
    createdAt: new Date().toISOString(),
  });

  const chat = updated.projects.find((project) => project.id === "default")?.chats[0];
  assert.equal(chat?.title, "Checkpoint work");
});

test("a withdrawn first message takes its title with it, unless the user named the chat", () => {
  const withChat = createChat(createInitialWorkspace(), "default");
  const chatId = withChat.selectedChatId!;
  const message = { id: "message-test", role: "user" as const, text: "Build a checkpoint system", createdAt: new Date().toISOString() };

  const withdrawn = withdrawMessage(appendMessage(withChat, "default", chatId, message), "default", chatId, "message-test");
  const chat = withdrawn.projects.find((project) => project.id === "default")?.chats[0];
  assert.equal(chat?.title, "Untitled chat");
  assert.equal(chat?.messages.length, 0);

  const named = renameChat(withChat, "default", chatId, "Checkpoints");
  const kept = withdrawMessage(appendMessage(named, "default", chatId, message), "default", chatId, "message-test");
  assert.equal(kept.projects.find((project) => project.id === "default")?.chats[0].title, "Checkpoints");
});

test("withdrawing a later message leaves the rest of the chat and its title alone", () => {
  const withChat = createChat(createInitialWorkspace(), "default");
  const chatId = withChat.selectedChatId!;
  const createdAt = new Date().toISOString();
  const first = appendMessage(withChat, "default", chatId, { id: "first", role: "user", text: "Build a checkpoint system", createdAt });
  const second = appendMessage(first, "default", chatId, { id: "second", role: "user", text: "Now add effects", createdAt });

  const chat = withdrawMessage(second, "default", chatId, "second").projects.find((project) => project.id === "default")?.chats[0];
  assert.deepEqual(chat?.messages.map((message) => message.id), ["first"]);
  assert.equal(chat?.title, "Build a checkpoint system");
  const untouched = withdrawMessage(second, "default", chatId, "missing").projects.find((project) => project.id === "default")?.chats[0];
  assert.equal(untouched, second.projects.find((project) => project.id === "default")?.chats[0]);
});

test("renaming ignores a blank name rather than saving an unreadable row", () => {
  const state = createProject(createInitialWorkspace(), "Obby");
  const projectId = state.selectedProjectId;
  assert.equal(renameProject(state, projectId, "   "), state);

  const renamed = renameProject(state, projectId, " Obby prototype ");
  assert.equal(renamed.projects.at(-1)?.name, "Obby prototype");
});

test("deleting the open chat selects another one in the same project", () => {
  const first = createChat(createInitialWorkspace(), "default");
  const second = createChat(first, "default");
  const openChatId = second.selectedChatId!;
  const remainingId = first.selectedChatId!;

  const deleted = deleteChat(second, "default", openChatId);
  assert.deepEqual(deleted.projects[0].chats.map((chat) => chat.id), [remainingId]);
  assert.equal(deleted.selectedChatId, remainingId);
});

test("chats are listed by when they were last worked in, and a tie keeps the stored order", () => {
  const chat = (id: string, updatedAt: string) => ({ id, updatedAt });
  const listed = chatsByActivity([
    chat("made-last", "2026-10-01T10:00:00.000Z"),
    chat("worked-in-today", "2026-10-07T09:00:00.000Z"),
    chat("tied-first", "2026-09-01T10:00:00.000Z"),
    chat("tied-second", "2026-09-01T10:00:00.000Z"),
    chat("unreadable", "not a date"),
  ]);
  assert.deepEqual(listed.map((entry) => entry.id), ["worked-in-today", "made-last", "tied-first", "tied-second", "unreadable"]);
});

test("deleting the open chat selects the one worked in most recently", () => {
  const first = createChat(createInitialWorkspace(), "default");
  const olderId = first.selectedChatId!;
  const second = createChat(first, "default");
  const third = createChat(second, "default");
  const openChatId = third.selectedChatId!;
  const worked = appendMessage(third, "default", olderId, {
    id: "message-test", role: "user", text: "Add a sword", createdAt: "2099-01-01T00:00:00.000Z",
  });

  assert.equal(deleteChat(worked, "default", openChatId).selectedChatId, olderId);
});

test("deleting the last chat in a project leaves nothing selected", () => {
  const state = createChat(createInitialWorkspace(), "default");
  const deleted = deleteChat(state, "default", state.selectedChatId!);
  assert.equal(deleted.selectedChatId, null);
  assert.equal(deleted.selectedProjectId, "default");
});

test("deleting the open project falls back to one that still exists", () => {
  const state = createChat(createProject(createInitialWorkspace(), "Obby"));
  const projectId = state.selectedProjectId;

  const deleted = deleteProject(state, projectId);
  assert.deepEqual(deleted.projects.map((project) => project.id), ["default"]);
  assert.equal(deleted.selectedProjectId, "default");
  assert.equal(deleted.selectedChatId, null);
});

test("the only project cannot be deleted", () => {
  const state = createInitialWorkspace();
  assert.equal(deleteProject(state, "default"), state);
});

test("a saved Record playtests choice from a build that had the switch loads and is dropped", () => {
  const workspace = normalizeWorkspace(createInitialWorkspace());
  const saved = normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, recordPlaytests: true } });
  assert.equal("recordPlaytests" in saved.preferences, false);
  assert.equal(saved.preferences.autoPlaytest, workspace.preferences.autoPlaytest);
});

test("the Studio selection is off unless the user turned it on, and a saved choice is kept", () => {
  const workspace = normalizeWorkspace(createInitialWorkspace());
  assert.equal(workspace.preferences.useStudioSelection, false);
  const on = normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, useStudioSelection: true } });
  assert.equal(on.preferences.useStudioSelection, true);
  const older: Record<string, unknown> = { ...workspace.preferences };
  delete older.useStudioSelection;
  assert.equal(normalizeWorkspace({ ...workspace, preferences: older }).preferences.useStudioSelection, false);
  assert.equal(normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, useStudioSelection: "yes" } }).preferences.useStudioSelection, false);
});

test("web search is off unless the user turned it on, and a saved choice to turn it on is kept", () => {
  const workspace = normalizeWorkspace(createInitialWorkspace());
  assert.equal(workspace.preferences.webSearch, false);
  const on = normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, webSearch: true } });
  assert.equal(on.preferences.webSearch, true);
  const older: Record<string, unknown> = { ...workspace.preferences };
  delete older.webSearch;
  assert.equal(normalizeWorkspace({ ...workspace, preferences: older }).preferences.webSearch, false);
  assert.equal(normalizeWorkspace({ ...workspace, preferences: { ...workspace.preferences, webSearch: "yes" } }).preferences.webSearch, false);
});

import { malformedWorkspace } from "../shared/workspace-validation";

test("a project keeps the instructions the user wrote, and clearing them leaves none stored", () => {
  const initial = createInitialWorkspace();
  const projectId = initial.projects[0].id;
  const set = setProjectInstructions(initial, projectId, "  Use Knit for services.\n");
  assert.equal(projectInstructions(set, projectId), "Use Knit for services.");
  assert.equal(set.projects[0].updatedAt, initial.projects[0].updatedAt, "writing instructions is not work on the place");
  assert.deepEqual(normalizeWorkspace(JSON.parse(JSON.stringify(set))), set, "they survive a save and a load");

  const cleared = setProjectInstructions(set, projectId, "  ");
  assert.equal(projectInstructions(cleared, projectId), undefined);
  assert.equal("instructions" in cleared.projects[0], false);

  const refused = setProjectInstructions(set, projectId, "x".repeat(8_001));
  assert.equal(refused, set, "text a run could not send leaves the project as it was");
  assert.equal(projectInstructions(initial, "missing"), undefined);
});

test("a workspace from before project instructions loads with none, and a damaged value needs recovery", () => {
  const initial = createInitialWorkspace();
  assert.equal(malformedWorkspace(initial), false);
  assert.equal(normalizeWorkspace(initial).projects[0].instructions, undefined);
  const damaged = { ...initial, projects: [{ ...initial.projects[0], instructions: 7 }] };
  assert.equal(malformedWorkspace(damaged), true, "normalizing would drop text the user wrote");
  const tooLong = { ...initial, projects: [{ ...initial.projects[0], instructions: "x".repeat(8_001) }] };
  assert.equal(malformedWorkspace(tooLong), true);
  assert.equal(malformedWorkspace({ ...initial, projects: [{ ...initial.projects[0], instructions: "Use Knit." }] }), false);
});

test("the model's reasoning shows unless the user turned it off, and a saved choice is kept", () => {
  assert.equal(createInitialWorkspace().preferences.showReasoning, true);
  const saved = JSON.parse(JSON.stringify(createInitialWorkspace()));
  delete saved.preferences.showReasoning;
  assert.equal(normalizeWorkspace(saved).preferences.showReasoning, true, "a workspace from before the switch shows it");
  saved.preferences.showReasoning = false;
  assert.equal(normalizeWorkspace(saved).preferences.showReasoning, false);
});

import { chatRunSettings, setChatRunSettings, setDefaultRunSettings } from "./model";

test("a chat's run settings are its own: Full auto or web search in one chat never reach another", () => {
  // Two chats in two projects, both from before run settings were kept per chat.
  let state = createChat(createInitialWorkspace());
  const firstProject = state.selectedProjectId;
  const first = state.selectedChatId!;
  state = createChat(createProject(state, "BID OR BOOM!"));
  const secondProject = state.selectedProjectId;
  const second = state.selectedChatId!;
  const before = chatRunSettings(state, secondProject, second);
  assert.deepEqual(chatRunSettings(state, firstProject, first), before);
  assert.equal(before.webSearch, false);

  state = setChatRunSettings(state, firstProject, first, { approvalMode: "Full auto", webSearch: true });
  assert.deepEqual(chatRunSettings(state, firstProject, first), { ...before, approvalMode: "Full auto", webSearch: true });
  assert.deepEqual(chatRunSettings(state, secondProject, second), before, "the other chat runs as it did");

  state = setChatRunSettings(state, secondProject, second, { autoPlaytest: !before.autoPlaytest });
  assert.deepEqual(chatRunSettings(state, secondProject, second), { ...before, autoPlaytest: !before.autoPlaytest });
  assert.deepEqual(chatRunSettings(state, firstProject, first), { ...before, approvalMode: "Full auto", webSearch: true });

  // The last choices are what a new chat starts with, and starting one moves nobody.
  state = createChat(state);
  assert.deepEqual(chatRunSettings(state, state.selectedProjectId, state.selectedChatId), { approvalMode: "Full auto", webSearch: true, autoPlaytest: !before.autoPlaytest, planFirst: false });
  assert.deepEqual(chatRunSettings(state, secondProject, second), { ...before, autoPlaytest: !before.autoPlaytest });
});

test("changing a default run setting keeps every existing chat on the setting it was using", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  const before = chatRunSettings(state, projectId, chatId);
  state = setDefaultRunSettings(state, { approvalMode: "Read only" });
  assert.equal(state.preferences.approvalMode, "Read only");
  assert.deepEqual(chatRunSettings(state, projectId, chatId), before);
  // No change, no rewrite.
  assert.equal(setDefaultRunSettings(state, { approvalMode: "Read only" }), state);
  // With no chat open only the defaults move.
  const draft = setChatRunSettings(state, projectId, null, { webSearch: true });
  assert.equal(draft.preferences.webSearch, true);
  assert.equal(chatRunSettings(draft, projectId, chatId).webSearch, false);
});

test("a chat's run settings survive being written to disk and read back, and junk is dropped", () => {
  const base = createChat(createInitialWorkspace());
  const projectId = base.selectedProjectId;
  const chatId = base.selectedChatId!;
  const saved = JSON.parse(JSON.stringify(setChatRunSettings(base, projectId, chatId, { approvalMode: "Ask first", webSearch: true })));
  const restored = normalizeWorkspace(saved);
  assert.equal(chatRunSettings(restored, projectId, chatId).approvalMode, "Ask first");
  assert.equal(chatRunSettings(restored, projectId, chatId).webSearch, true);

  saved.projects[0].chats[0].runSettings = { approvalMode: "Sometimes", autoPlaytest: "yes", webSearch: 1 };
  const junk = normalizeWorkspace(saved);
  assert.equal(junk.projects[0].chats[0].runSettings, undefined, "nothing valid, nothing kept");
  assert.deepEqual(chatRunSettings(junk, projectId, chatId), chatRunSettings(junk, projectId, null));
});

test("Plan first is off by default and kept per chat like the other run settings", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const first = state.selectedChatId!;
  assert.equal(chatRunSettings(state, projectId, first).planFirst, false);
  state = createChat(state);
  const second = state.selectedChatId!;
  state = setChatRunSettings(state, projectId, first, { planFirst: true });
  assert.equal(chatRunSettings(state, projectId, first).planFirst, true);
  assert.equal(chatRunSettings(state, projectId, second).planFirst, false, "the other chat still acts at once");
  const restored = normalizeWorkspace(JSON.parse(JSON.stringify(state)));
  assert.equal(chatRunSettings(restored, projectId, first).planFirst, true);
  assert.equal(restored.preferences.planFirst, true, "a new chat starts with the last choice");
});

test("a reply marked as a plan survives a reload; the mark on a prompt is junk and costs the message", () => {
  let state = createChat(createInitialWorkspace());
  const projectId = state.selectedProjectId;
  const chatId = state.selectedChatId!;
  state = appendMessage(state, projectId, chatId, { id: "m1", role: "user", text: "Add a shop", createdAt: "2026-12-01T00:00:00.000Z" });
  state = appendMessage(state, projectId, chatId, { id: "m2", role: "assistant", text: "1. Add a ShopGui", createdAt: "2026-12-01T00:00:01.000Z", plan: true });
  const saved = JSON.parse(JSON.stringify(state));
  const messages = () => normalizeWorkspace(saved).projects[0].chats[0].messages;
  assert.equal(messages().find((message) => message.id === "m2")?.plan, true);
  saved.projects[0].chats[0].messages[0].plan = true;
  assert.equal(messages().some((message) => message.id === "m1"), false);
});
