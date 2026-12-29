# pi-video-read

Adds **video input** to [pi](https://github.com/badlogic/pi-mono): the `read` tool
accepts video files (`.mp4 .m4v .webm .mov .mkv .avi .ogv`), and a
video-capable model behind an OpenAI-compatible API (e.g. **radiance**, **vLLM**) actually
receives the video via the `video_url` content part.

```
pi -p --model radiance/qwen3.8-flash-next "Use the read tool to read /tmp/vtest/test.mp4, then describe it."
```

## How it works (3 mechanisms)

1. **`read` tool override.** The extension registers a tool named `read` that
   replaces the built-in one. For video file paths it returns a text
   confirmation plus `details.video = { id, path, mimeType, size, readAt }`,
   which pi **persists in the session JSONL** (so it survives resume/restart).
   All other paths are delegated verbatim to the built-in read tool — text and
   images behave exactly as stock pi. `renderCall`/`renderResult` are omitted
   so the TUI reuses the built-in renderers.
2. **`before_provider_request` payload injection.** pi's `openai-completions`
   provider has no video content-part type: tool-result content parts that are
   not `text` or `image` are *silently dropped* when converting to the wire
   payload. So the video is injected at the **final payload level**: the hook
   walks the outgoing `messages`, and immediately after each `tool` message
   whose `tool_call_id` corresponds to a persisted video read, it inserts a
   `user` message carrying the video — mirroring the pattern pi itself uses to
   carry tool-result images to OpenAI:

   ```json
   {
     "role": "user",
     "content": [
       { "type": "video_url", "video_url": { "url": "data:video/mp4;base64,<...>" } },
       { "type": "text", "text": "[pi-video-read] Attached video from reading: /path/to/video.mp4 (968.0 KB)" }
     ]
   }
   ```

   The whole hook is wrapped in try/catch: on any internal error it logs to
   stderr and leaves the payload untouched (never breaks the request).
   Base64 data is cached (path + mtime + size keyed, 16-entry LRU with a
   ~100 MB total byte budget), so re-attaching on every subsequent request is
   cheap; a modified file is re-read automatically.
3. **`before_agent_start` system prompt.** Appends a short "Video input"
   section telling the model the read tool accepts video and what it can do
   with it (describe, answer questions about events; audio is not analyzed).

## Model capability gating

Whether a video is actually attached depends on the **active model** declaring it:

| Case | Result |
|---|---|
| `ctx.model.input` contains `"video"` | `allowed` — attach |
| The model is **explicitly declared** in `<agentDir>/models.json` for that provider + id and that declaration has no `"video"` | `refused` — no attachment: the `read` tool returns a message telling the user to add `"video"` to that model's `input` array or switch to a video-capable model, and `before_provider_request` withholds any video already in the session |
| Anything else — auto-discovered router models, ids with no `models.json` entry, extension-registered providers, no `ctx.model` | `unknown` — **fail open**, attach exactly as before |

Fail-open is deliberate. pi stamps `input: ["text"]` on every model it auto-discovers
from a router, whatever the server can really do, so a plain `input.includes("video")`
check would take video away from every working setup whose model is not hand-declared.
The gate therefore only ever refuses on something you wrote down yourself. That file is
parsed locally (`//` comments stripped like pi does, and — more forgivingly than pi —
trailing commas too) and cached on `(path, mtime, size)`, so editing `models.json`
mid-session takes effect on the next read; a missing or unparseable `models.json` means
"nothing is declared", i.e. fail open.

**pi does not support `"video"` as an input modality.** Its `models.json` schema allows
only `"text" | "image"`, and a schema error discards the whole file, so the value has to
be unlocked in pi itself. `tools/pi-video-input-patch.cjs` does that: it edits pi's
*installed* files, so you run it once per install, after installing pi and again after
every pi update (it is written for pi **1.12.0** and refuses to run against any other
version). Where to run it is up to you — in my setup it is one step in the container
image's build, immediately after the pinned `npm install -g`, so the image can never ship
with an unpatched pi; anywhere that runs after the install, as whoever owns it, and
before pi starts is equally fine. It widens the modality list in the minified
`dist/bundle/chunks/chunk-*.js` the `pi` binary actually runs (the chunk name is a
content hash and changes with every pi release, so the patcher greps for
`MODEL_INPUT_MODALITIES` rather than hardcoding a filename) and in `pi-ai`'s
`dist/providers/model-schema.js`, the unminified list pi's SDK path imports. pi then ignores
`"video"` completely (every consumer in pi and pi-ai tests a boolean
`input.includes("image")`); this extension is the only thing that reads it. On an unpatched pi
the value cannot appear in `models.json` at all, and everything here falls back to
fail-open.

If you cannot patch pi, declare the model from an extension instead: providers registered
with `pi.registerProvider()` are never validated against `models.json`'s schema, so you
can hand it `input: ["text", "image", "video"]` directly and the gate sees `allowed`
with no patch to pi at all.

### Running the patcher by hand

It ships with this repo because the extension is the only thing that cares about the
value, but it is a standalone zero-dependency CommonJS script — nothing here imports it.
It patches the *installed* pi, so it has to run as whoever owns that install (root for a
global `npm install -g`), and it is idempotent:

```bash
sudo node tools/pi-video-input-patch.cjs          # patch the global install
node tools/pi-video-input-patch.cjs               # EACCES on the first write, and it says why
PI_PATCH_ROOT=/tmp/pi-copy/node_modules/@earendil-works/pi-coding-agent \
  node tools/pi-video-input-patch.cjs             # a copy, for re-verifying anchors
```

(Any run against a pi that is not 1.12.0 stops at the version assert before it gets that
far — that is the intended behaviour, not a permissions problem.)

It asserts the installed version, asserts exact anchor counts before and after every
replacement, then verifies by actually running `pi --offline --list-models` against a
throwaway agent dir containing a `"video"` model — so a pi that has moved on fails loudly
instead of producing an install that rejects your `models.json`. The header of the script
explains which anchors to re-check, and why the modality list has to be found by grepping
for `MODEL_INPUT_MODALITIES` rather than by a chunk filename (content-hashed, changes
every release).

## Install

```bash
pi install /workdir/pi-video-read        # adds to ~/.pi/agent/settings.json packages
```

or for a quick test without installing:

```bash
pi -e /workdir/pi-video-read/pi-extension/video-read/index.ts
```

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PI_VIDEO_READ_MAX_BYTES` | `20971520` (20 MB) | Max video file size readable in one read. |
| `PI_VIDEO_READ_DEBUG` | unset | When set, logs to stderr: one line per injection (`[pi-video-read] injected video <path> (<size>) after tool_call_id <id>`), one per withheld video, and one per gated video read (`capability=allowed\|unknown`). |

## Verified wire format (curl)

```bash
curl -s http://localhost:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d "$(python3 - <<'EOF'
import base64, json
b64 = base64.b64encode(open("/tmp/vtest/test.mp4","rb").read()).decode()
print(json.dumps({"model":"qwen3.8-flash-next","max_tokens":300,
  "messages":[{"role":"user","content":[
    {"type":"video_url","video_url":{"url":f"data:video/mp4;base64,{b64}"}},
    {"type":"text","text":"Describe this video."}]}]}))
EOF
)"
```

→ the model correctly describes the scene (grassy hill, tree, burrow hole,
slowly zooming camera, small dark creature). Cost for this ~0.97 MB / 10 s
clip: ≈2,343 prompt tokens.

## Limitations

- **Frame sampling is server-side.** The server picks the frames — vLLM sampled ~32
  frames per video in testing; very fast changes between sampled frames can be missed.
- **Audio is not analyzed.** Only the visual track reaches the model.
- **Token cost re-attaches on every request.** Once a video is read in a
  session, it is injected into *every* subsequent provider request in that
  session (the tool message stays in context). Observed ~2,200 tokens/MB; a
  10 s, ~1 MB clip costs ≈2,300 tokens per request. Reading the same video
  again adds another attachment.
- **Text-only models cannot consume it — but only declared ones are stopped.** A video
  sent to a model that cannot see it is a 400 ("not a multimodal model" / similar), so a
  model that `models.json` declares without `"video"` now gets a refusal instead of a
  request (see *Model capability gating*). A model pi auto-discovered is still not
  refused on a guess: it gets the video, and if that server cannot handle it you get the
  400 as before.
- **`"video"` in `models.json` needs a patched pi.** Stock pi rejects the value and
  takes the entire `models.json` down with it; see *Model capability gating* for the
  `tools/pi-video-input-patch.cjs` script and the `pi.registerProvider()` way around it.
- **Server-side caps may apply.** vLLM-style servers' `--limit-mm-per-prompt` can cap the
  number of media items per request; with several videos attached the request
  may be rejected once the cap is exceeded.
