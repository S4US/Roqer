# Image generation

Roqer can ask an image model for the flat pictures an effect or an interface
needs: particle sprites and light textures, UI icons and item art, decals and
signs, and tileable surface textures. You bring the model: the ChatGPT or
Google plan you connected in Roqer, with no key; OpenAI's image API with your
own key; or
any server that speaks the same `/images/generations` API, such as a local
one. The agent writes the prompt, Roqer makes the call,
measures what comes back, shows it to the agent and to you, and the agent
then previews it in Studio and uploads it when it is right.

The integration is off until you turn it on. Flipbooks (anything that plays
across frames) and effect meshes still come from
[Blender](blender.md); the image tool is for a single drawn or lit shape.

## What you need

- **An image model.** One of:
  - the ChatGPT account connected under **Models**, through Codex's own image
    tool. No key: each picture counts against your plan's image allowance, as
    a picture made in ChatGPT does (see [The ChatGPT plan](#the-chatgpt-plan));
  - the Google account connected under **Models**, through Antigravity's own
    image tool. No key either, but opaque pictures only (see
    [The Google plan](#the-google-plan));
  - an OpenAI API key that may use the Images API (the default model is
    `gpt-image-1`);
  - an OpenRouter key, with any model in OpenRouter's image list (the
    default is `openai/gpt-image-1`). OpenRouter has its own image API, not
    OpenAI's, so choose **OpenRouter** rather than the compatible server;
  - an OpenAI-compatible server's address and, if it needs one, a key.

  The source must return PNG files: OpenAI does when asked, OpenRouter is
  asked for PNG from models that offer it, and a compatible server has to be
  set to PNG.
- **A Roblox Open Cloud API key**, to upload the pictures into your place.
  Without one, the agent can still generate, measure and preview, but cannot
  upload. See [Roblox Open Cloud in Roqer](configuration.md#roblox-open-cloud-in-roqer).

## Turn it on

1. Open **Settings → Images** in Roqer.
2. Click **Change** and choose **ChatGPT plan (no key)**, **Google plan
   through Antigravity (no key)**, **OpenAI**,
   **OpenRouter** or **OpenAI-compatible server**. For the last three, name the
   model, paste the key, and pick a default quality. **Save**.
3. **Test** asks without making a picture. For the ChatGPT plan it asks Codex
   whether ChatGPT is connected and its plan can make pictures; for the Google
   plan, whether Antigravity is connected. For a server it
   asks about the model; for OpenRouter it also says what the model takes: a
   transparent background, a quality, how many pictures a call, reference
   pictures.
4. Turn on **Generate images**.

While it is on with what it needs, the agent is offered an `image` tool.
Turning it off, or removing the key, takes the tool away from the next run,
and a run already going gets a refusal from its next call.

## How a call works

Each call asks for one to four pictures from one prompt, with:

- a **kind**: `light` (flares, glows, rings, ray bursts; on black, used with
  `LightEmission` 1), `matter` (slashes, puffs, bursts, debris; on
  transparent, crisp edges), `icon` (transparent, 512 pixels), `decal`
  (opaque) or `tile` (opaque, seams measured). The kind sets the default
  background and size and which checks run.
- a **name**, the file stem: `rune_ring` makes `rune_ring.png` and
  `rune_ring_2.png`.
- optionally a **quality** for this call, a **reference**: an earlier output of
  the same chat to vary rather than draw afresh, and **preview_in_studio**.

Every call is irreversible, because it sends the prompt to the image provider
and spends your key or plan. Roqer asks you before each one unless the chat
is in Full auto, and one run may make at most 24 pictures. The approval card
shows the prompt. If the provider refuses a prompt, the agent reads the
provider's reason and nothing is made.

The result the agent reads names the job, the model that answered and any
rewording the provider made, and for each picture the file's path and what
Roqer measured. One picture is attached as a preview, or a review sheet when
the call made several. Transparent pictures are shown over a dark ground, the
way they will glow in a game.

## The ChatGPT plan

Roqer's runs keep Codex's own image tool off, like every built-in Codex tool,
because it would act outside Roqer's approvals. An image call from the ChatGPT
plan instead gets a Codex process of its own, on Roqer's Codex home and
sign-in, with:

- every other built-in Codex tool still off, a read-only sandbox, and none of
  Roqer's Studio tools;
- one conversation per picture, asked for exactly that picture, driven by the
  account's default model at its lightest effort. Codex's image tool draws it
  either way;
- the picture read from Codex's answer itself, never from a path, and Codex's
  own copy under its home removed once read. A second picture in the same
  answer is not kept, and anything else Codex starts ends the call.

The image tool draws at its own size, 1254 pixels square, so Roqer scales each
picture down to the size the call asked for, keeping its transparency. It takes
no quality setting, so the agent's quality is ignored. A reference picture is
passed to it as a picture to vary. When the plan's image allowance runs out,
the agent is told so, with when it resets if Codex says.

## The Google plan

Antigravity's runs in Roqer refuse every built-in Antigravity tool. An image
call from the Google plan gets an `agy` process of its own, in a private home
like a run's (see [configuration](configuration.md)), whose gate lets through
only Antigravity's `image-generator` subagent and the `generate_image` tool it
draws with. The shell, file writes, the web and any other subagent stay
refused, and the home has none of Roqer's Studio tools. Each picture gets its
own process. The picture is taken from the conversation folder inside that
home, never from a path the model wrote, and the home is deleted afterwards.
When the subagent draws more than once, its last picture is kept.

Antigravity's image tool draws opaque JPEG pictures, 1024 pixels square;
asked for transparency, it paints a checkerboard into the picture. So this
source makes `light` pictures on black, which add light with `LightEmission`
1, and opaque decals and tiles. It refuses a transparent picture (`matter`,
`icon`, or any call with a transparent background) and tells the agent so,
rather than return one that only looks transparent. Roqer turns each picture
into a PNG at the size the call asked for.

Google has not said clearly whether its consumer plans allow another app to
drive the Antigravity CLI. Its forum has a staff answer that a local,
single-user app running the unmodified CLI is permitted, and other answers
that wrapping the CLI in third-party apps breaks the terms. Choosing this
source is the same decision as connecting Antigravity for runs. An AI Studio
API key, through the OpenAI-compatible or OpenRouter source, avoids the
question.

## What Roqer checks

Roqer does not judge a picture by eye. It reads the pixels and tells the
agent:

- the size, whether it is square and a power of two, and how much of the
  frame is drawn;
- which **family** the picture landed in: crisp drawn matter, soft light,
  mixed, or opaque with no transparency. A light texture that came back with
  hard edges, or a drawn shape that came back soft, gets a line saying what to
  ask for instead;
- how much of the drawn area is at **full brightness**, beside the medians of
  the studied textures (about 1% for soft light, 19% for crisp matter, 29%
  for mixed), because a texture that is mostly full-bright reads as cheap;
- for a ring, whether it is **even all round**, which reads as clip art;
- for a tile, how much the opposite **edges** differ, which shows as a seam.

The agent is told to read these before using a picture, and to iterate at
most twice on one texture before drawing it in Blender or taking one from the
Creator Store.

## Previewing in Studio

With `preview_in_studio`, the pictures are copied into your Roblox Studio
install and come back as `rbxasset://textures/roqer-preview/...` addresses,
so a texture can be seen on a ParticleEmitter, Beam or Decal before any
upload. The same rules as Blender's previews apply: the addresses work on
your computer only, previews older than seven days are removed, and the
agent must replace every preview address with an uploaded asset before the
work is done. See [Previewing textures in Studio](blender.md#previewing-textures-in-studio).

## Into the place

The settled pictures go up with `upload_assets` as Decals, and each
`imageId` goes into the emitter, label or decal. Uploads pass the
[upload ledger](configuration.md#your-uploads), so a picture that was
already uploaded is not uploaded again, and each upload records the file's
name and hash. Each picture's prompt, model and server are written beside it
in a `.json` file, so an upload can say where its picture came from.

## Safety

- The key is encrypted with the operating system's credential store and
  never reaches the window or the model.
- Prompts go only to the server you set. Roqer sends nothing to a server of
  its own.
- Every call is approved outside Full auto, classified like an upload or a
  Blender job, and bounded per run.
- The agent is told what never to ask for: brands, named characters, logos,
  text, recognisable people, another game's assets.

## Where Roqer keeps things

- **Settings:** `image-generation.json` in Roqer's data folder, with the key
  encrypted. A file Roqer cannot read is moved aside, Settings says so, and
  you enter the settings again.
- **Jobs:** `image-jobs/` in Roqer's data folder, one folder per call with a
  `job.json`, the PNG files and a `.json` beside each. Folders older than
  seven days, and all but the newest 40, are removed when a new job starts.
- **Previews in the chat:** the pictures the results card shows are kept
  with the run, like screenshots.

## Limits

- The server must answer with PNG files. JPEG or WebP output is refused with
  a message saying so.
- A reference may be an earlier output of the same chat only, named as the
  result named it (`jobId/file.png`). An edit needs a server with an
  `/images/edits` route (OpenAI has one) or, on OpenRouter, a model that
  takes reference pictures.
- On OpenRouter, Roqer reads the model's capabilities first and sends only
  the fields it takes. A model with no transparent background gets the
  background asked for in words and returns an opaque picture, which the
  result's family line says; OpenAI's image models through OpenRouter take
  it as a field. A model that makes one picture a call is asked once per
  picture.
- On OpenRouter, a size reaches the model as an aspect ratio and, when the
  model lists them, a resolution tier. A model with no tiers chooses its own
  pixel size, so a `512x512` request can come back larger. The result reports
  the size Roqer measured.
- Roqer sends the prompt as the agent wrote it, with the background added in
  words for servers that take no background field. The provider's own
  rewording, when it reports one, is shown to the agent.
- Image generation through a ChatGPT, Claude or Google subscription is not
  wired; the tool uses the key or server set in Settings → Images, whichever
  provider drives the chat.
