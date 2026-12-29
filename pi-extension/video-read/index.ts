/**
 * pi-video-read — adds VIDEO input to pi.
 *
 * Three mechanisms:
 *   (A) Overrides the built-in `read` tool. Video file paths (.mp4 .m4v .webm
 *       .mov .mkv .avi .ogv) are handled by a video branch that records the
 *       attachment in the tool result `details` (persisted to the session
 *       JSONL). Everything else is delegated verbatim to the built-in read.
 *   (B) `before_provider_request` hook: pi's openai-completions provider has
 *       no `video_url` content-part type and would silently drop one, so the
 *       video is injected at the final payload level, as a `user` message
 *       immediately after the matching `tool` message — the same pattern pi
 *       uses to carry tool-result images to OpenAI-compatible APIs.
 *   (C) `before_agent_start` hook: appends a short "Video input" section to
 *       the system prompt so the model knows how to use the capability.
 *
 * Everything is gated on the ACTIVE MODEL declaring video input (see
 * `videoCapabilityFor` below): `allowed` when `model.input` contains "video",
 * `refused` only when the model is explicitly declared in models.json without it,
 * and `unknown` (fail open, attach exactly as before) for everything pi
 * auto-discovered. `"video"` is not a value stock pi accepts in models.json — the
 * container widens pi's installed dist at build time
 * (docker/pi-video-input-patch.cjs in the agent-container repo), and pi itself then
 * ignores the value; this file is its only consumer.
 *
 * Node built-ins only; no npm dependencies. Loaded via jiti (no build step).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createReadToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** Lower-cased video extension → MIME type. */
const VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".ogv": "video/ogg",
};

/** Default per-video size cap: 20 MB. Override with PI_VIDEO_READ_MAX_BYTES. */
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

/** Max entries in the base64 cache (insertion-ordered LRU). */
const B64_CACHE_MAX = 16;

/** Max total base64 characters held in the cache (~100 MB), so a handful of large videos cannot exhaust process memory. Entries larger than the budget are used but not cached. */
const B64_CACHE_BUDGET = 100 * 1024 * 1024;

/** Shape of the attachment record persisted in the tool result `details`. */
interface VideoAttachment {
  id: string;
  path: string;
  mimeType: string;
  size: number;
  readAt: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function maxSizeBytes(): number {
  const raw = process.env.PI_VIDEO_READ_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_MAX_BYTES;
}

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function videoMimeFor(pathValue: string): string | undefined {
  return VIDEO_MIME[path.extname(pathValue).toLowerCase()];
}

/** Unicode space characters the built-in read normalizes to a regular space. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Cheap mirror of the built-in read's path normalization (pi's
 * `normalizePath({ trim, normalizeUnicodeSpaces, stripAtPrefix })` in
 * dist/utils/paths.js). `resolveReadPath` itself is not exported from the
 * package root, so the practical parts (trim, unicode spaces, leading `@`)
 * are duplicated here; the macOS NFD/screenshot variants are intentionally
 * not mirrored (screenshot-specific, irrelevant for video paths).
 */
function normalizeVideoInput(input: string): string {
  let p = input.replace(UNICODE_SPACES, " ").trim();
  if (p.startsWith("@")) p = p.slice(1);
  return p;
}

/** Resolve a user-supplied path: expand a leading `~`, resolve relative to cwd. */
function resolveVideoPath(input: string, cwd: string): string {
  let p = normalizeVideoInput(input);
  if (/^file:\/\//.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      // Not a valid file URL; keep the raw path as-is.
    }
  }
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(os.homedir(), p.slice(1).replace(/^[\\/]+/, ""));
  }
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(cwd, p);
}

/** Stable 12-char handle for a video file (for logging/debug). */
function videoId(absPath: string, mtimeMs: number, size: number): string {
  return createHash("sha256").update(`${absPath}|${mtimeMs}|${size}`).digest("hex").slice(0, 12);
}

/**
 * Read + base64-encode a video file, with an insertion-ordered LRU cache
 * keyed by path|mtime|size, so re-injection on later requests is cheap and
 * a changed file is automatically re-read (new key).
 */
const b64Cache = new Map<string, string>();
/** Total base64 characters currently held in b64Cache (keeps the LRU under the byte budget). */
let b64CacheBytes = 0;
function readVideoBase64(absPath: string, mtimeMs: number, size: number): string | null {
  const key = `${absPath}|${mtimeMs}|${size}`;
  const hit = b64Cache.get(key);
  if (hit !== undefined) {
    b64Cache.delete(key);
    b64Cache.set(key, hit);
    return hit;
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  const b64 = buf.toString("base64");
  // Cache only entries that fit the budget; oversized entries are returned but not retained.
  if (b64.length <= B64_CACHE_BUDGET) {
    b64Cache.set(key, b64);
    b64CacheBytes += b64.length;
    while (b64Cache.size > B64_CACHE_MAX || b64CacheBytes > B64_CACHE_BUDGET) {
      const oldest = b64Cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = b64Cache.get(oldest);
      if (evicted !== undefined) b64CacheBytes -= evicted.length;
      b64Cache.delete(oldest);
    }
  }
  return b64;
}

// ---------------------------------------------------------------------------
// Model capability gating
// ---------------------------------------------------------------------------

/**
 * Whether a video may be attached to the current model.
 *
 * `allowed` — the live model object says it takes video (`input` contains "video").
 * `refused` — the model is EXPLICITLY declared in models.json for its provider and
 *             that declaration does not include "video". This is the only case in
 *             which a video is not attached.
 * `unknown` — everything else: models pi auto-discovered from the router, models with
 *             no models.json entry, providers registered by an extension, or no
 *             `ctx.model` at all. FAILS OPEN and attaches, exactly as this extension
 *             did before the gate existed.
 *
 * Fail-open is not laziness, it is the compatibility requirement: pi fills in
 * `input: ["text"]` for every auto-discovered router model regardless of what the
 * server actually accepts, so a naive `input.includes("video")` check would break the
 * working setup of anyone whose video-capable model is not hand-declared in
 * models.json. Refusing on a guess would be a regression; refusing on an explicit
 * declaration is the opposite — the user wrote "this model takes text and image", and
 * sending video to it is a guaranteed 400 from the server.
 */
type VideoCapability = "allowed" | "refused" | "unknown";

/**
 * The slice of pi's `Model` this extension needs, so the helpers also accept a
 * `ctx.model` that is undefined (and a plain object in tests).
 *
 * `input` is widened to `readonly string[]` in exactly this one place, deliberately:
 * pi's declared type is `("text" | "image")[]`, which is only true of an UNPATCHED pi.
 * The container's build-time patch widens pi's own models.json schema, so `"video"`
 * genuinely exists at runtime and the shipped types are what lag behind. Widening it
 * here keeps `any` out of the rest of the file, and the wider type stays correct on a
 * stock pi (where the value simply never appears).
 */
interface ModelLike {
  provider?: string;
  id?: string;
  input?: readonly string[];
}

/** `provider/id` for log lines and tool-result text. */
function describeModel(model: ModelLike | undefined): string {
  if (!model || typeof model.id !== "string" || model.id === "") return "no model reported by pi";
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

/**
 * pi's agent config dir, i.e. where models.json lives. pi exports `getAgentDir` from
 * its package root (`dist/index.d.ts:2`), which handles `PI_CODING_AGENT_DIR` and the
 * `~/.pi/agent` default for us — same import specifier the extension already uses, so
 * it costs nothing. `getModelsPath` is NOT exported, hence the join below. The
 * fallback only matters if a future pi stops exporting `getAgentDir`: a helper that
 * cannot find the config dir must degrade to "nothing is declared", which fails open.
 */
function resolveAgentDir(): string {
  try {
    const dir = getAgentDir();
    if (typeof dir === "string" && dir.trim() !== "") return dir;
  } catch {
    // getAgentDir only reads an env var and homedir(); nothing here is worth
    // failing a tool call over.
  }
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (fromEnv && fromEnv.trim() !== "") return fromEnv.trim();
  return path.join(os.homedir(), ".pi", "agent");
}

/**
 * Strip `//` and block comments and drop trailing commas, so the committed
 * `.pi/agent/models.json` — which is annotated with `//` notes — parses with
 * JSON.parse. pi does the same via its internal `stripJsonComments`, which is not
 * exported, hence this local copy. pi does NOT allow trailing commas; we are
 * deliberately more forgiving, because the only consequence of a parse failure here
 * is "nothing is declared" (fail open) — pi's own typebox schema stays the strict
 * validator of that file.
 */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      const end = text.indexOf("\n", i + 2);
      if (end === -1) {
        i = text.length;
      } else {
        i = end;
        out += "\n"; // keep line numbering for the (rare) parse error message
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    // Trailing comma: only a comma directly before a closer, and only outside a
    // string, so string content is never rewritten.
    if (ch === "}" || ch === "]") out = out.replace(/,\s*$/, "");
    out += ch;
  }
  return out;
}

/**
 * Declaration index: `${providerId}/${modelId}` -> that declaration's `input` array
 * (empty when the declaration omits `input`). Null means "models.json missing or
 * unreadable", which callers treat as "nothing is declared".
 *
 * Cached on (path, mtime, size): the gate runs on every video read and every provider
 * request, so steady state costs one stat(). Editing models.json mid-session changes
 * the mtime and the next call re-parses it — handy while deciding which model to
 * declare video for. Negative results are cached too, so a broken file is not
 * re-parsed per request (a fix to it is still picked up).
 */
let declarationsCache: {
  file: string;
  mtimeMs: number;
  size: number;
  declared: Map<string, readonly string[]> | null;
} | null = null;

function declaredModelInputs(): Map<string, readonly string[]> | null {
  const file = path.join(resolveAgentDir(), "models.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    declarationsCache = null;
    return null;
  }
  if (!stat.isFile()) {
    declarationsCache = null;
    return null;
  }
  if (
    declarationsCache &&
    declarationsCache.file === file &&
    declarationsCache.mtimeMs === stat.mtimeMs &&
    declarationsCache.size === stat.size
  ) {
    return declarationsCache.declared;
  }

  let declared: Map<string, readonly string[]> | null = null;
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      providers?: Record<string, { models?: Array<{ id?: unknown; input?: unknown }> } | undefined>;
    };
    declared = new Map<string, readonly string[]>();
    for (const [providerId, provider] of Object.entries(parsed?.providers ?? {})) {
      for (const model of provider?.models ?? []) {
        if (typeof model?.id !== "string" || model.id === "") continue;
        const input = Array.isArray(model.input) ? model.input.filter((value): value is string => typeof value === "string") : [];
        declared.set(`${providerId}/${model.id}`, input);
      }
    }
  } catch (error) {
    // Any read/parse problem means we know nothing about what is declared, and
    // knowing nothing must never cost anyone a working video read: fail open.
    declared = null;
    if (process.env.PI_VIDEO_READ_DEBUG) {
      console.error(
        `[pi-video-read] could not read model declarations from ${file}: ${(error as Error).message}; treating every model as undeclared (fail open)`,
      );
    }
  }
  declarationsCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, declared };
  return declared;
}

/** The gate. Exported for manual testing only — pi uses just the default export. */
export function videoCapabilityFor(model: ModelLike | undefined): VideoCapability {
  if (!model || typeof model.id !== "string" || model.id === "") return "unknown";
  if ((model.input ?? []).includes("video")) return "allowed";
  const declared = declaredModelInputs();
  if (!declared) return "unknown";
  // Not declared => we have no statement about this model's modalities: an
  // auto-discovered router model, an extension-registered provider, or a model pi
  // filled in with its `input: ["text"]` default. Refusing on that is not our call.
  if (!declared.has(`${model.provider ?? ""}/${model.id}`)) return "unknown";
  return "refused";
}

/** What the model is told when the gate refuses. One paragraph, so it can relay it. */
function videoRefusalText(model: ModelLike | undefined, requestedPath: string): string {
  return (
    `Did not attach ${requestedPath}: the current model (${describeModel(model)}) is declared in models.json ` +
    `without "video" in its "input" array, so this extension treats it as unable to see video and sending the ` +
    `file would only produce an API error. To allow it, add "video" to that model's "input" array in ` +
    `${path.join(resolveAgentDir(), "models.json")} — stock pi's schema rejects "video", so the container image has ` +
    `to be built with the pi dist patch — or switch to a model that declares video input. Text and image reads ` +
    `are unaffected by this gate.`
  );
}

// ---------------------------------------------------------------------------
// (A) Video branch for the read tool
// ---------------------------------------------------------------------------

async function executeVideoRead(inputPath: string, cwd: string) {
  const absPath = resolveVideoPath(inputPath, cwd);
  // The raw input's extension already matched, so the resolved path's MIME is
  // defined in practice; fall back to the input's MIME, then a default, so
  // details.video.mimeType is always a real string.
  const mimeType = videoMimeFor(absPath) ?? videoMimeFor(inputPath) ?? "video/mp4";
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    throw new Error(`Video file not found: ${absPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Video file not found (not a regular file): ${absPath}`);
  }
  const cap = maxSizeBytes();
  if (stat.size > cap) {
    throw new Error(
      `Video file is ${humanSize(stat.size)}, exceeds the ${humanSize(cap)} limit ` +
        `(set PI_VIDEO_READ_MAX_BYTES to change). Use a smaller or shorter video.`,
    );
  }
  const id = videoId(absPath, stat.mtimeMs, stat.size);
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Read video file [${mimeType}] (${humanSize(stat.size)})\n` +
          "The video is attached to this conversation and sent to the model for visual " +
          `analysis — you can describe it and answer questions about what happens in it. ` +
          `Audio is not analyzed. [pi-video:${id}]`,
      },
    ],
    details: {
      video: { id, path: absPath, mimeType, size: stat.size, readAt: Date.now() } satisfies VideoAttachment,
    },
  };
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // The full built-in read ToolDefinition (parameters, promptSnippet,
  // promptGuidelines, execute, ...). We do NOT pass its renderCall/renderResult
  // to registerTool: the TUI then falls back to the built-in renderers.
  // Note: the built-in is created with the process cwd captured at extension-load
  // time, while pi registers the stock built-in read with the session cwd. The
  // video branch below always resolves via ctx.cwd; delegated (non-video) reads
  // only differ from stock pi if the session cwd diverges from the process cwd,
  // which is rare in practice.
  const builtIn = createReadToolDefinition(process.cwd());

  // -------------------------------------------------------------------
  // (A) Override the built-in `read` tool for video files
  // -------------------------------------------------------------------
  pi.registerTool({
    name: "read",
    label: "read",
    description:
      builtIn.description +
      " Also supports video files (mp4, m4v, webm, mov, mkv, avi, ogv); the video is sent to the model for visual analysis.",
    parameters: builtIn.parameters,
    promptSnippet: builtIn.promptSnippet,
    promptGuidelines: [
      ...(builtIn.promptGuidelines ?? []),
      "Use read on video files to view their content; the video is attached to the conversation for the model to analyze.",
    ],
    constrainedSampling: builtIn.constrainedSampling,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const p = (params as { path?: unknown } | undefined)?.path;
      // Normalize before the extension check so e.g. " /tmp/x.MP4 " or
      // "test\u00A0.mp4" also hit the video branch instead of falling through to
      // a garbled binary text read.
      if (typeof p === "string") {
        const norm = normalizeVideoInput(p);
        if (videoMimeFor(norm) !== undefined) {
          // Gate on the model's declared modality. A refusal returns plain text and,
          // crucially, NO details.video — the payload injector keys off that record, so
          // refusing here is also what keeps the video out of every later request.
          const capability = videoCapabilityFor(ctx.model);
          if (capability === "refused") {
            if (process.env.PI_VIDEO_READ_DEBUG) {
              console.error(
                `[pi-video-read] refused video read ${norm}: ${describeModel(ctx.model)} is declared in models.json without "video" in its input array`,
              );
            }
            // No details.video: that record is what before_provider_request keys off,
            // so an empty details is also what keeps the bytes out of the wire payload.
            // (details is required by pi's AgentToolResult, hence the explicit object.)
            return { content: [{ type: "text" as const, text: videoRefusalText(ctx.model, norm) }], details: {} };
          }
          if (process.env.PI_VIDEO_READ_DEBUG) {
            console.error(`[pi-video-read] video read ${norm}: ${describeModel(ctx.model)} capability=${capability}`);
          }
          return executeVideoRead(norm, ctx.cwd);
        }
      }
      // Non-video: delegate verbatim to the built-in read (text/images unchanged).
      return builtIn.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  // -------------------------------------------------------------------
  // (B) Inject the video into the final provider payload
  // -------------------------------------------------------------------
  pi.on("before_provider_request", (event, ctx) => {
    try {
      // 1. Collect video attachments from session tool results.
      //    details.video is persisted in the session JSONL, so it survives
      //    resume/restart.
      const attachments = new Map<string, VideoAttachment>();
      for (const entry of ctx.sessionManager.getEntries()) {
        const e = entry as
          | {
              type?: string;
              message?: { role?: string; toolCallId?: string; details?: { video?: VideoAttachment } };
            }
          | undefined;
        const msg = e?.message;
        if (e?.type === "message" && msg?.role === "toolResult" && msg.details?.video && typeof msg.toolCallId === "string") {
          attachments.set(msg.toolCallId, msg.details.video);
        }
      }
      if (attachments.size === 0) return; // nothing to do

      // 1b. Capability gate. The read tool already refuses, so this is defence in
      //     depth for a video that IS in the session but must not go out any more —
      //     typically the user switching from a video-capable model to one declared
      //     image/text-only mid-session. Checked after the attachment scan on
      //     purpose: with no videos in the session there is nothing being withheld,
      //     and a debug log should not claim otherwise on every single request.
      if (videoCapabilityFor(ctx.model) === "refused") {
        if (process.env.PI_VIDEO_READ_DEBUG) {
          console.error(
            `[pi-video-read] withheld ${attachments.size} video(s): ${describeModel(ctx.model)} is declared in models.json without "video" in its input array`,
          );
        }
        return;
      }

      // 2. Only handle OpenAI chat-completions style payloads.
      const payload = event.payload as { messages?: unknown } | null | undefined;
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) return;
      const messages = payload.messages as Array<{ role?: string; tool_call_id?: string } | null | undefined>;

      // 3. Single pass: rebuild the array, inserting a user message with the
      //    video immediately after each matching tool message.
      const cap = maxSizeBytes();
      const newMessages: unknown[] = [];
      let inserted = 0;
      for (const m of messages) {
        newMessages.push(m);
        if (!m || m.role !== "tool" || typeof m.tool_call_id !== "string") continue;
        const att = attachments.get(m.tool_call_id);
        if (!att) continue;

        let stat: fs.Stats | null = null;
        try {
          stat = fs.statSync(att.path);
        } catch {
          stat = null;
        }

        if (!stat) {
          newMessages.push({
            role: "user",
            content: [
              { type: "text", text: `[pi-video-read] Video file no longer available: ${att.path} (it was attached when read)` },
            ],
          });
          inserted++;
          if (process.env.PI_VIDEO_READ_DEBUG) {
            console.error(`[pi-video-read] video no longer available ${att.path} after tool_call_id ${m.tool_call_id}`);
          }
          continue;
        }
        if (stat.size > cap) {
          newMessages.push({
            role: "user",
            content: [
              { type: "text", text: `[pi-video-read] Video file ${att.path} now exceeds the size limit; not attached` },
            ],
          });
          inserted++;
          if (process.env.PI_VIDEO_READ_DEBUG) {
            console.error(`[pi-video-read] video exceeds size limit ${att.path} after tool_call_id ${m.tool_call_id}`);
          }
          continue;
        }

        const b64 = readVideoBase64(att.path, stat.mtimeMs, stat.size);
        if (b64 === null) {
          newMessages.push({
            role: "user",
            content: [{ type: "text", text: `[pi-video-read] Could not read video file: ${att.path}; not attached` }],
          });
          inserted++;
          if (process.env.PI_VIDEO_READ_DEBUG) {
            console.error(`[pi-video-read] failed to read video ${att.path} after tool_call_id ${m.tool_call_id}`);
          }
          continue;
        }

        const mimeType = att.mimeType || videoMimeFor(att.path) || "video/mp4";
        newMessages.push({
          role: "user",
          content: [
            { type: "video_url", video_url: { url: `data:${mimeType};base64,${b64}` } },
            { type: "text", text: `[pi-video-read] Attached video from reading: ${att.path} (${humanSize(stat.size)})` },
          ],
        });
        inserted++;
        if (process.env.PI_VIDEO_READ_DEBUG) {
          console.error(`[pi-video-read] injected video ${att.path} (${humanSize(stat.size)}) after tool_call_id ${m.tool_call_id}`);
        }
      }

      // 4. Nothing inserted → keep the payload unchanged.
      if (inserted === 0) return;
      return { ...(payload as object), messages: newMessages };
    } catch (err) {
      // Never break the request on internal errors.
      console.error("[pi-video-read] before_provider_request failed:", err);
    }
  });

  // -------------------------------------------------------------------
  // (C) System prompt: tell the model about video input
  // -------------------------------------------------------------------
  pi.on("before_agent_start", (event) => {
    // Only advertise video support when read is actually active in the prompt.
    // Fail-open: if the field is absent at runtime, append as before.
    const selected = event.systemPromptOptions?.selectedTools;
    if (selected && !selected.includes("read")) return;
    return {
      systemPrompt:
        event.systemPrompt +
        "\n\n## Video input (pi-video-read)\n" +
        "- The read tool also supports video files (.mp4 .m4v .webm .mov .mkv .avi .ogv). " +
        "Reading a video file attaches the video to the conversation so the model can watch and understand it; " +
        "the tool result text confirms the attachment.\n" +
        "- You can describe what happens in a video, answer questions about events, and note changes over time. " +
        "Audio in videos is not analyzed. Large videos consume many context tokens.",
    };
  });
}
