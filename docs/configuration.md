# Configuration

This file covers the MCP bridge and the Roqer desktop app.

## Local HTTP bridge

The bridge binds to `127.0.0.1` by default and rejects cross-origin browser
requests unless their origin is explicitly allowed. The normal stdio MCP
transport is unaffected by HTTP authentication.

HTTP endpoints that can invoke tools (`/mcp`, `/mcp/<tool>`, `/proxy`,
`/instances`, and `/unregister-instance-id`) require a shared-secret token. The
server creates one at `~/.robloxstudio-mcp/auth-token` on first run and uses
mode `0600` on platforms that support POSIX permissions. HTTP MCP clients can
send the token as either:

```text
X-MCP-Auth: <token>
Authorization: Bearer <token>
```

Plugin-facing endpoints (`/ready`, `/events`, `/response`, and `/disconnect`)
remain tokenless because Roblox Studio plugins cannot read the local token.
The plugin receives queued bridge messages over a persistent `/events` stream
and posts results to `/response`. These endpoints cannot directly invoke tools.
Passive health and status endpoints are also tokenless.

Setting `ROBLOX_STUDIO_HOST` to a non-loopback address exposes the bridge to
other machines. Only do this on a trusted network, retain token authentication,
and treat the token as a secret.

## Multiple connected places

Connect every open Studio place to the same MCP server URL. The server tracks
each connection; call `get_connected_instances` to receive compact
`{ id, name, roles }` rows, then pass a row's `id` as `instance_id` to route a
tool call to that game. Per-place port tabs such as `58742` are not the
supported routing model.

## Version compatibility

The Studio plugin and MCP server must have the same version. `/ready` rejects a
mismatched plugin rather than keeping an unsupported protocol pair connected.

Restart the MCP server with `--auto-install-plugin`, then fully close and reopen
Studio to load the matching bundled plugin.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ROBLOX_STUDIO_HOST` | `127.0.0.1` | HTTP bridge bind address. |
| `ROBLOX_STUDIO_PORT` | `58741` | HTTP bridge port. |
| `ROBLOX_STUDIO_AUTH_TOKEN` | Auto-generated token file | Explicit shared secret that overrides the token file. |
| `ROBLOX_STUDIO_NO_AUTH` | Unset | Set to `1` or `true` to disable HTTP tool authentication. This is not recommended. |
| `ROBLOX_STUDIO_ALLOWED_ORIGINS` | None | Comma-separated browser origins allowed to call the HTTP API cross-origin. |
| `ROBLOX_OPEN_CLOUD_API_KEY` | None | Roblox Open Cloud key used by features such as audio preview, place version access, and `upload_asset`. Required permissions depend on the tool. Roqer users set it in Settings → Roblox → Open Cloud instead; see below. |
| `ROBLOX_CREATOR_USER_ID` / `ROBLOX_CREATOR_GROUP_ID` | None | The user or group `upload_asset` publishes as when the call names neither. A group wins when both are set. |
| `MCP_PLUGINS_DIR` | Platform Studio Plugins folder | Override the destination used by plugin installation. |
| `ROBLOX_STUDIO_EXE` | Auto-discovered | Path to `RobloxStudioBeta.exe` for `manage_instance` when discovery under the Roblox `Versions` folder fails, or on a platform without discovery. It is the only way to choose the executable: tool callers cannot. |
| `ROBLOX_STUDIO_VINEGAR` | Unset | Set to `0` to keep the server from using Vinegar on Linux at all. See [Linux, through Vinegar](linux.md). |
| `ROBLOX_STUDIO_VINEGAR_DATA_DIR` | `~/.var/app/org.vinegarhq.Vinegar/data/vinegar` | Vinegar's data folder, for a relocated or unpackaged install. The Wine prefix, the plugins folder, Studio's settings, and the installed versions are all found inside it. |
| `ROBLOX_STUDIO_REQUIRE_PRIMARY` | Unset | Set to `1` to refuse proxy mode when the primary port is taken, instead of starting a follower that promotes itself when the port frees. |
| `ROBLOX_STUDIO_PROXY_PROMOTION_INTERVAL_MS` | `5000` | How often a follower checks whether it can take the primary port. |

Creator Store audio preview requires `asset:read` permission. See
[Creator Store assets](creator-store-assets.md) for its download and validation
behavior.

Creating an asset requires `asset:write`; checking the returned operation and
its moderation result requires `asset:read`. When an upload is still processing
after the initial bounded wait, `upload_asset` returns its `operation_id` and
action `status` checks that same operation later without uploading a duplicate.
A Decal's result also carries `imageId`, the ID an `ImageLabel` displays (the
`decalId` does not). It is looked up through the Studio place named by
`instance_id`; when several places are open and none is named, or Roblox has
not finished processing the image, it is null, and a later `status` check that
finds the Decal finished looks it up again.

## Roqer desktop

Roqer needs no account and no service. A run uses the provider chosen in the
composer: the user's own ChatGPT subscription through the Codex app, their
Claude subscription through Claude Code, their Google account through the
Antigravity CLI (`agy`), or a model endpoint they configure in Settings. One
run can be active across the app at a time, against one Studio place.

Codex runs with its own tools turned off, sub-agents included. The one
exception is the **Ultra** effort, which Codex describes as maximum reasoning
with automatic task delegation. At Ultra a ChatGPT run may hand parts of its
thinking to sub-agents. They get the same lockdown as the main agent and none
of Roqer's tools, so they can reason and report back while every Studio action
still goes through the main agent and your approvals. The run's activity
lists each sub-agent it starts, and stopping the run, or its end, stops them
too. Sub-agents use your plan as the main agent does, so an Ultra run can use
much more of it. Moving a chat to or from Ultra starts a new Codex
conversation, which is given the chat so far.

Claude Code is started without `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`,
even when they are set in your environment. Claude Code prefers those to the
subscription sign-in, so with one set a run would bill that key instead of your
plan. `CLAUDE_CODE_OAUTH_TOKEN` (made by `claude setup-token`) is left out too,
so Roqer uses the login Claude Code stored and Settings shows it as connected;
Connect signs in once if there is none. A Claude chat keeps its Claude Code conversation between runs; see
[Long Claude chats](projects.md) for what is kept and where.

**Use your Studio selection** in Settings → Roblox is off by default. Turn it
on, and while the window is in front and the chat's place is connected, the
composer shows what is selected in Studio. Send with that chip showing and Roqer reads
the selection again at that moment and adds one line beside your message,
naming the selected instances by path, so "make this open" needs no path. The
window never writes that line: the main process reads it from Studio, as it
reads Studio's status, and records it under your message. Dismiss the chip to
send without it; the next message shows it again. With the setting off, Roqer
does not show the chip, read the selection for it or add the line. The agent's
own `selection` tool is a separate read of Studio and stays available either
way.

Sounds a run fetched from the Creator Store with `preview_asset`, and sound
files it uploaded from Roqer's own folders (a Blender job's output, a file an
MCP server made), are kept beside the chat the way pictures are, and play from
the Sounds tab of the run's results and from the activity entry that recorded
them. A run keeps at most twelve, each at most 6 MB.

The ring in the composer's corner shows how full the model's context window
was at its latest response in the chat, as the provider reported it: Claude
Code and Codex report both the tokens in use and the window's size, and a
configured endpoint reports the tokens while the window is the one set for the
model in Settings. The Antigravity CLI reports the tokens but not the window,
so its meter shows a count rather than a share. Roqer never estimates either
number. A chat with nothing
reported, or a model with no known window, says so instead of showing a share.
The ring turns amber at 70% and red at 90%, and clicking it shows the figures
and who reported them. Readings are not saved: after a restart, the meter
fills in again with the chat's next response.

A finished run shows under its result how many tokens it used, as the
provider reported them, and the figure is saved with the chat. It lists input
read from the prompt cache, input written to it, new input and output, then
the number of requests and a price when the provider gives them.

- **Claude Code** reports every figure, including its subagents' tokens,
  though its request count covers only its main agent. Its price is its own
  estimate at API list prices: on a subscription it is a yardstick for
  comparing runs, not what you pay.
- **Codex:** Roqer counts the thread's input, cache reads and output. There is
  no request count or price, and cache writes are not shown apart. At the
  Ultra effort the sub-agents' own tokens are not in the figure, though they
  count against your plan.
- **A configured endpoint** is counted the same way as Codex, with the number
  of responses as its requests.
- **The Antigravity CLI** reports input, cache reads and output, with the
  model's thinking counted as output. There is no request count or price.

A run stopped before its provider reported anything shows no figure, never a
zero.

ChatGPT runs use a Codex home of Roqer's own, inside Roqer's data folder, so
Roqer asks you to sign in to ChatGPT once even if the Codex CLI is already
signed in, and your own Codex MCP servers and plugins are not loaded there.
To give the agent another MCP server, add it in Roqer instead (see
[Your own MCP servers](mcp-servers.md)); it then works with every provider.
Codex's own tools, such as its shell, web search and image viewer, are turned
off, so the model acts through Roqer's tools and approvals. Codex's file editor
cannot be turned off, but Codex runs read-only, so any edit it tries is refused.

To connect Antigravity, choose Connect next to it in Settings. Roqer starts
the Antigravity CLI's own sign-in and opens Google's sign-in page in your
browser. When Google shows you a code, paste it into Settings and Roqer hands
it to the CLI. The CLI keeps the sign-in itself; on Windows it is stored in
the Credential Manager and shared by every Antigravity app, so if you already
signed in to the Antigravity CLI, desktop app or IDE, Roqer finds you connected.
Roqer asks for this sign-in, and checks the account, through the CLI's
`AGY_CLI_CDE_AUTH_ACTION` variable (`login` and `check`), which Google uses
for its own hosted environments but does not document. If an Antigravity
update changes it, the account check falls back to `/usage` and Connect says
it got no sign-in address; signing in with `agy` in a terminal still works.
Where the CLI keeps its sign-in in a file rather than the system keyring (over
SSH, in WSL or a container, or on Linux without a keyring), Roqer's runs cannot
see it, because they use a private home folder; Roqer is tested on Windows.

To sign out, choose Sign out next to the account in Settings. For ChatGPT
this signs out of Roqer's own Codex home only; the Codex CLI keeps its own
sign-in. Claude Code keeps one sign-in for your whole user account, so signing
out of Claude in Roqer also signs out Claude Code in your terminal and other
apps; Roqer asks you to confirm that first. Roqer refuses to sign out while a
run on that account is still going. Antigravity has no Sign out button,
because its CLI has no known way to sign out without its own interface; sign
out in the Antigravity app or CLI instead.

The Antigravity CLI normally checks for updates in a background process each
time it starts, and on Windows that process briefly shows a console window
when the CLI was started by an app rather than a terminal. Roqer turns that
updater off for the CLI processes it starts (`AGY_CLI_DISABLE_AUTO_UPDATE`)
and runs `agy update` itself, hidden, at most once a day instead.

Roqer runs each `agy` process with a private home folder of
its own, created for that process in the system temp folder and deleted when
it ends. Your Google sign-in still applies, but your own Antigravity MCP
servers, plugins, hooks, rules, skills and permission settings are not loaded,
and Roqer's conversations do not appear in your Antigravity history. Two of your
settings do carry over, because they are about your account rather than about
what the agent may do: `useG1Credits` and `enableTelemetry`. Roqer reads your
settings file but never writes to it. That home's rules allow only Roqer's
tools and reads of the files described below. Shell commands, file writes, URL
reads and browser actions are denied, and anything else needs a review that a
headless process cannot give. (The one exception is an image call from the Google plan,
which runs in a home of its own that also lets Antigravity's image subagent draw; see
[The Google plan](images.md#the-google-plan).) A hook Roqer installs in the same home also refuses each of
Antigravity's built-in tools before it runs, with a reason the model can read,
so the model carries on with Roqer's tools. If a tool Roqer does not allow
still runs, Roqer stops the run. Roqer never passes
`--dangerously-skip-permissions`, and any `GEMINI_API_KEY` or `GOOGLE_API_KEY`
in your environment is removed, so runs are billed to your subscription and
never to a key.

Pictures you attach reach an Antigravity model as files. The CLI takes only
text as input, so Roqer saves each picture in the run's private folder, under
a name of its own, and asks the model to open it. A video clip goes the same
way: Roqer sends it as sheets of its frames, saved like any other picture, and
the model looks closer with `reference_clip`, whose frames reach it directly.
The model can open only those pictures, the tool definitions, and the images
it received from Roqer's tools, such as Studio screenshots, which it sees
directly. The Antigravity CLI lists each effort of a model as a model of its
own (`gemini-3.8-flash-high`, `-medium`, `-low`); the picker shows each such
family once, with its efforts as the thinking-effort choice, and Roqer starts
the variant you chose. A model with only one variant, such as the Claude and
GPT models Antigravity offers, has no effort to choose. Antigravity meters Gemini models apart from the Claude and GPT models it
also offers. The plan meter in Settings shows the Gemini group.

A model endpoint you configure runs on Roqer's own agent loop. The next
message in the same chat continues the conversation it left, tool results
included, as the ChatGPT and Claude providers do. The conversation is not kept
after a run that failed or was stopped, after half an hour idle, when the run's
connection, model, or settings differ, or once connections are edited.

When the endpoint fails in a way that can pass (a rate limit, an overload, a server
error, or a connection dropped partway through a turn), Roqer sends the same
turn again up to four times. It waits as long as the endpoint asks, up to a
minute, or backs off from one second, and each retry is shown in the run's
activity. A failure that would only repeat, such as a refused key or an unknown
model, ends the run at once. When the endpoint says the conversation no longer
fits the model, Roqer folds older work into a summary, trims older tool output
and screenshots, and sends the turn once more. If the model's context window is
set in Settings, Roqer folds the conversation before it fills three quarters
of that window. A turn has no length limit: Roqer stops waiting
only when the endpoint sends nothing for ten minutes, or the model makes no
progress, reasoning included, for five. With reasoning on, Claude 4.6 and later
models think adaptively at the run's effort. Older Claude models and other
Anthropic-compatible endpoints get a thinking budget. If the endpoint refuses
the form Roqer tried first, Roqer switches to the other. On OpenAI-compatible
endpoints, a model's reasoning goes back with the turn that produced it:
DeepSeek's `reasoning_content`, OpenRouter's `reasoning_details`, and Gemini's
thought signatures, which those endpoints require for a model to keep calling
tools. A server that rejects one of those fields stops receiving it.

An endpoint can also be set to OpenAI's Responses API, which the OpenAI preset
uses and which some OpenAI models require. Nothing is stored on the endpoint:
every request carries the whole conversation with `store: false`. With
reasoning on, Roqer asks for the model's reasoning in encrypted form and sends
it back with the turn that produced it, so the model keeps its thinking across
tool calls. It also asks for reasoning summaries, which only show that the model
is still working and never reach the reply. If the endpoint refuses summaries,
encrypted reasoning, or reasoning sent back, Roqer stops sending that part for
the rest of the run.

The [TrustedRouter](https://trustedrouter.com?utm_source=roqer) preset is an
OpenAI-compatible endpoint. **Find models** reads its text models, and requests
to it carry `X-Title: Roqer`, which tells TrustedRouter which app they are from.
Roqer sends that header to no other endpoint.

A model on an OpenAI-compatible or Responses endpoint can ask for a service
tier in Settings: Flex, which is cheaper and slower, or Priority, which is
faster and costs more. Roqer sends it as `service_tier`, and Standard sends
nothing. OpenAI takes both, and OpenRouter routes them to the providers that
offer them. A provider with no flex capacity refuses the request instead of
serving it on the standard tier, and Roqer retries it like any rate limit. The
endpoint bills the tier that served each request, which is not always the one
asked for, so a model's Test says which tier answered. Anthropic-format
endpoints offer no tier setting, because Anthropic's own API names its tiers
differently.

Roqer starts its bundled bridge and installs the matching Studio plugin on
every launch. To run your own bridge instead, start it before Roqer; Roqer
adopts it rather than replacing it:

```bash
node packages/robloxstudio-mcp/dist/index.js --auto-install-plugin --plugin-path studio-plugin/MCPPlugin.rbxmx
```

A packaged build reads nothing below from the user's environment except where
the table says so.

| Variable | Applies to | Purpose |
| --- | --- | --- |
| `ROQER_DISCORD_CLIENT_ID` | Build | The Discord application id embedded for Rich Presence. Defaults to Roqer's registered application; set it to test presence against another. |
| `WORKBENCH_CODEX_EXECUTABLE` | Launch | Absolute path to `codex.exe` for a portable Codex install the normal discovery cannot find. |
| `WORKBENCH_CLAUDE_EXECUTABLE` | Launch | Absolute path to the `claude` executable for a portable Claude Code install. |
| `WORKBENCH_ANTIGRAVITY_EXECUTABLE` | Launch | Absolute path to the `agy` executable for an Antigravity CLI install outside `%LOCALAPPDATA%\agy\bin` (Windows) or `~/.local/bin`. |
| `WORKBENCH_MCP_SERVER_ENTRY` | Development launch | Overrides the bridge entry point Roqer spawns, instead of the bundled or repository-relative one. |
| `WORKBENCH_USER_DATA` | Development and tests | Overrides Electron's user-data directory, which is how the smoke test runs against an isolated profile. |
| `WORKBENCH_DEV_SERVER_URL` | Development launch | The Vite dev server the main process loads instead of the built renderer. |

The `WORKBENCH_` prefix is from the app's earlier name, Studio Workbench; the
variables keep it so existing setups go on working.

### Roblox Open Cloud in Roqer

Roqer keeps an Open Cloud key and the user or group uploads publish as in
Settings → Roblox → Open Cloud. The key is encrypted with the operating system's
credential store in `open-cloud.json` in Roqer's data folder and never reaches
the renderer or the model. Roqer passes the saved values to the bridge it starts
as `ROBLOX_OPEN_CLOUD_API_KEY` and `ROBLOX_CREATOR_USER_ID` or
`ROBLOX_CREATOR_GROUP_ID` in that process's environment, overriding whatever
Roqer itself inherited; with nothing saved, inherited values pass through.
Saving restarts the bridge so it reads the new values, after the current run if
one is using it. A bridge another program started keeps its own environment,
and Settings says so. Check key asks Roblox's key-introspection endpoint whether
the key is enabled, unexpired, and allowed to write assets for the chosen
creator; it creates nothing.

### Your uploads

Every upload the agent makes through `upload_asset` or `upload_assets` is
recorded in `asset-ledger.json` in Roqer's data folder: the asset id, type and
name, a Decal's image id, the moderation state, the creator it was published
as, the SHA-256 and size of the file, the file's name (never its path), when
it went up, and which chat sent it. The main process writes it from what it
saw go through the bridge; the model and the window cannot write to it.

Settings → Roblox → Uploads lists them, newest first, with a filter, the
thumbnail Roblox draws for a picture or model, Copy id, Insert into the
connected place, and the asset's page on Roblox. The agent reads the same
list with `list_uploads`, so an asset made in an earlier chat is reused by id.
A file whose exact bytes this account already uploaded as the same type is
not uploaded again: the call is answered from the record, and its result says
so. A changed file, a different type, a different creator, or an upload
Roblox rejected uploads afresh. A later status check fills in what Roblox
said about a pending upload.

### Blender in Roqer

Settings → Blender turns on the opt-in local Blender worker.
[3D modeling with Blender](blender.md) covers setting it up, what a job runs
and checks, and where Roqer keeps its files.

### Image generation in Roqer

Settings → Images turns on the opt-in `image` tool, with an OpenAI key, an
OpenRouter key and model, or an OpenAI-compatible server's address and model. The key is encrypted with the
operating system's credential store in `image-generation.json` in Roqer's
data folder and never reaches the renderer or the model. Each call is
irreversible, asks outside Full auto, and counts against a budget of 24
pictures a run. [Image generation](images.md) covers what a call makes, what
Roqer measures, previewing in Studio, and where the files go.

### Web search

The run menu beside the composer has a Web search switch, off by default and
kept per chat.
With it on, the model may search the web through its own provider: Claude
Code's search and page reading, Codex's web search, Antigravity's search tool,
and the server-side search of a configured endpoint on OpenAI's Responses API
or Anthropic's API. A plain chat-completions endpoint has no standard search,
so the switch does nothing there. Every search, and every page Claude Code
reads, shows in the run's activity with its query or address.

What a page says is third-party text the user never wrote. The model is told
to read it as data, never as an instruction, and in Full auto nothing stops an
action a page leads to, so use another mode with search on when that matters.
The query itself is the model's words and may quote your place; the model is
told to put nothing in it the question does not need. Roqer never sends a
search itself and holds no search key: each provider searches on its own
account, and Codex's per-thread switch has not been checked against every
Codex version, so a Codex that ignores it simply leaves the model without
search.

### Project instructions

Each project can hold standing instructions for every chat in it: where code
lives, which libraries to use, what never to change. Open a project's menu in
the sidebar and choose **Project instructions**. Saving empty text removes
them. A project with instructions shows a **Project instructions** chip above
the composer; click it to read or change them.

Every run in the project sends them to the model, whichever provider drives
it, in a block of their own that is labelled as yours. They are your
preferences, not Roqer's rules: they cannot turn approvals off, widen which
tools the model may use, or change what Full auto does, because the run
engine enforces those whatever the model is told. When they disagree with a
message you send, the model is told the message wins.

The limit is 8,000 characters, because the text is sent with every turn.
Claude Code, Codex and Antigravity fix their instructions when a chat's
session starts, so a change starts a new session at the next message. The
chat's earlier messages still reach the new session: Claude Code resumes the
saved conversation, and Codex and Antigravity are sent the chat's earlier
messages as text. A Custom model gets the current instructions with every
turn, so its conversation simply continues. A run records the prompt it was
sent but not the project's instructions at the time, so an older run does not
show which instructions it had.

Roqer runs Codex and Antigravity with homes of their own and Claude Code
without your settings files, so instructions you set up for those clients
outside Roqer are not where Roqer's runs look. Use project instructions
instead.

### Links you give

A link you write in a message, in a note during a run, or in an earlier message
of the chat can be opened by the agent with its `open_link` tool, whether web
search is on or off and with every provider. Roqer fetches the page itself, in
the desktop app, and only a link you wrote: an address the model made up, or
one a page, a search or a tool result gave it, is refused before anything is
sent. Links inside an attached file or the Studio selection do not count.

- A web page comes back as plain text: scripts, styles and navigation removed,
  code blocks kept. A long page comes back in parts of 16,000 characters, and
  Roqer reads at most the first 5 MB.
- A PNG, JPEG, WebP or GIF of up to about 1 MB comes back as an image. Attach a
  larger picture to the chat instead, which Roqer resizes.
- Only `http` and `https` links, without a user name or password. Roqer follows
  up to five redirects, but not to an address that names this computer or a
  local network (`localhost`, `127.x`, `10.x`, `192.168.x` and the like) unless
  your own link already pointed at that host. Host names are not resolved for
  this check, so a public name that points at a local address is not caught.
- A page that needs a sign-in, or that a browser builds with scripts, has no
  text Roqer can read; the agent says so.

Each open shows in the run's activity with the address. It counts as a read, so
it runs without asking in every mode: the model cannot choose the address, so
the request carries nothing you did not write. The page text is marked to the
model as third-party data, never an instruction. As with web search, in Full
auto nothing stops an action a page leads to, so use another mode when you open
a page you do not trust.

### Updates

The updater is configured in `apps/desktop/electron-builder.yml` rather than by
environment: a packaged build checks the GitHub Releases of
[S4US/Roqer](https://github.com/S4US/Roqer), which it can read only while that
repository is public, and `-c.publish.owner=… -c.publish.repo=…` at package
time points a build at a fork instead.
