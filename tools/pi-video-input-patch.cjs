#!/usr/bin/env node
/**
 * Widen pi's models.json schema so `"video"` is a legal model input modality.
 *
 * INTENDED FOR PI 1.12.0. `PINNED_VERSION` below is the authority and the script refuses
 * to run against any other version — deliberately, because a patch that silently stops
 * matching turns into an image whose models.json is rejected at runtime.
 *
 * WHY THIS EXISTS
 * ---------------
 * pi's models.json schema types a model's input modalities as an array of a two-value
 * union and nothing else: `ModelInputModalitySchema = oneOf(MODEL_INPUT_MODALITIES)`,
 * with `MODEL_INPUT_MODALITIES = ["text", "image"]`. Declaring `"input": ["text",
 * "image", "video"]` for a video-capable model behind an OpenAI-compatible server
 * (radiance, vLLM, …) therefore fails validation — and pi does not degrade gracefully on
 * a schema error: `ModelConfig.load()` replaces the WHOLE file with an empty config plus
 * `Invalid models.json schema: ...`, so every declared model in the file disappears
 * (auto-discovered router models excepted). An `"video"`
 * typo in models.json does not cost you one model, it costs you the file.
 *
 * There is no supported way in to widen that union. The schema is compiled at
 * module-eval time (`const validateModelsConfig = Compile(ModelsConfigSchema)`), and
 * typebox 1.3.27's `Compile` is eager codegen: by the time any extension body runs,
 * the validator is already a finished function and mutating the schema objects cannot
 * affect it. Nor is there a "register an input modality" hook. So the only place left
 * is pi's own installed dist, patched at image build time.
 *
 * WHY BOTH COPIES
 * ---------------
 * The modality list exists twice, in two different packages.
 *
 * `pi-coding-agent/dist/bundle/chunks/chunk-<HASH>.js` is the minified bundle the `pi`
 * binary actually executes (`bin.pi` = dist/bundle/cli.js -> cli-runtime.js ->
 * chunks/*), and it carries its own inlined `MODEL_INPUT_MODALITIES=["text","image"]`.
 * The chunk's name is a content hash and changes with every pi release, so the file is
 * DISCOVERED by grepping `dist/bundle/chunks/*.js` for the anchor instead of being
 * hardcoded — 0.87.1's `chunk-OJP47DM6.js` is long gone, and hardcoding a hash would
 * turn the next bump into a confusing "file not found" instead of a clear anchor miss.
 *
 * `@earendil-works/pi-ai/dist/providers/model-schema.js` holds the unminified
 * `export const MODEL_INPUT_MODALITIES = ["text", "image"]` that pi's SDK path
 * (`dist/core/pi-ai-schemas.js`) imports and wraps in `Type.Unsafe`. pi-ai used to be
 * nested under pi-coding-agent's own node_modules and is now hoisted to a SIBLING
 * package under `@earendil-works/`, so both layouts are probed. Patching only the
 * bundle leaves anything importing the package's `main`/SDK entry rejecting the same
 * file. The `.d.ts` patch is types-only: `ModelInputModality` is declared as
 * `Static<typeof ModelInputModalitySchema>`, so widening that one `readonly` tuple
 * makes the exported type admit "video" the way the runtime now does.
 *
 * IS `"video"` DANGEROUS ONCE ACCEPTED?
 * -------------------------------------
 * No. Every consumer in pi and pi-ai treats input as a set of booleans —
 * `model.input.includes("image")` (pi-ai dist/api/transform-messages.js, api/openai-completions.js,
 * api/google-shared.js, api/openai-responses-shared.js, api/mistral-conversations.js;
 * pi dist/core/tools/read.js, dist/cli/list-models.js) — and the `/model` picker never
 * reads `input` at all. An extra element is inert: it changes nothing about what pi
 * sends to a provider. `"video"` is pure metadata, read by the pi-video-read extension
 * (pi-video-read/pi-extension/video-read/index.ts), which is what actually decides
 * whether a video gets attached to a request. Extension-registered providers
 * (`pi.registerProvider()`) are never validated against this schema at all, which is
 * the escape hatch when patching is not possible.
 *
 * WHY THE STEP SITS NEXT TO THE PINNED INSTALL (see Dockerfile)
 * -------------------------------------------------------------
 * `pi update --self` or a plain `npm install -g @earendil-works/pi-coding-agent@X`
 * rewrites the install and silently discards this patch — the build would then produce
 * an image whose models.json is rejected at runtime with no build-time hint. The
 * Dockerfile keeps this step in the same region as the pinned install (before
 * `USER node`, since the global install is root-owned), and the version assert below is
 * the loud half of that contract: the anchors in PATCHES are verified against
 * PINNED_VERSION only, and a version that moves must be re-verified by hand.
 *
 * WHY THE COUNT ASSERTIONS
 * ------------------------
 * A missed anchor has to break the build, not degrade into a silently unpatched image.
 * Each patch asserts the anchor count BEFORE writing and re-reads the file to assert
 * the result AFTER. The two .js patches are hard failures. The .d.ts patch is
 * types-only and warn-and-skip, so an upstream cosmetic type reshuffle cannot fail a
 * build that would otherwise work. Every expected count is 1 in 1.12.0 — the modality
 * list is a single shared constant per package now, where 0.87.1 spelled the union out
 * twice per file (ModelDefinitionSchema + modelOverrides schema). A count that differs
 * from 1 means pi moved again, which is exactly the case that must not be guessed at.
 *
 * A DO NOT TOUCH, noted here because it will bite whoever re-anchors this: the bundle
 * still contains `Literal("text"),Literal("image")` — but that occurrence belongs to an
 * UNRELATED schema (the image input-limits schema, `Array(Union([...]), {contains:
 * Literal("image")})`). It must not be widened. The old 0.87.1 anchors matched it
 * happily, which is why the anchors here are the `MODEL_INPUT_MODALITIES` constant
 * itself and why the counts are asserted exactly.
 *
 * IDEMPOTENT BY DESIGN: an already-patched tree (0 anchors, N patched strings) is
 * reported and skipped, so re-running this by hand while re-verifying a pi bump is a
 * no-op instead of a confusing hard failure. The hard failure stays for a genuine
 * mismatch (unexpected anchor count, or post-write verification failing).
 *
 * RE-VERIFYING ON A PI BUMP (run from this repo's root, inside a container with the new
 * pi; PI_PATCH_ROOT points at a copy of the pi-coding-agent install, and pi-ai is found
 * beside it):
 *   cp -a /usr/local/lib/node_modules/@earendil-works /tmp/pi-copy-parent
 *   grep -rho 'MODEL_INPUT_MODALITIES=\[[^]]*\]' /tmp/pi-copy-parent/pi-coding-agent/dist/bundle/chunks
 *   grep -rn 'MODEL_INPUT_MODALITIES = ' /tmp/pi-copy-parent/pi-ai/dist/providers/model-schema.js
 *   PI_PATCH_ROOT=/tmp/pi-copy-parent/pi-coding-agent node tools/pi-video-input-patch.cjs
 * Then bump PINNED_VERSION here and the pin in the agent-container image's Dockerfile
 * together (that image is what runs this script; here it is
 * `COPY pi-video-read/tools/pi-video-input-patch.cjs`, left in the image at
 * /opt/pi-video-read/pi-video-input-patch.cjs for re-running by hand). Both greps must
 * print a two-value list; anything else (three values, a renamed constant, a schema
 * that validates `input` some other way — e.g. upstream shipping "video" itself, which
 * would make this whole script obsolete) has to be understood before editing PATCHES.
 *
 * The `.js.map` sidecars keep describing the unpatched sources. Nothing in node or pi
 * reads sourcemaps at runtime (devtools only), so that mismatch is cosmetic.
 *
 * Zero dependencies, CommonJS (`.cjs` so it runs regardless of the nearest package.json
 * `"type"`), and it writes only inside ROOT.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

/** The only pi version these anchors were verified against. Bump with the Dockerfile pin. */
const PINNED_VERSION = "1.12.0";

/**
 * Install root to patch. Overridable ONLY so the script can be re-run against a
 * private copy of the install while re-verifying anchors for a pi bump; the image
 * build never sets it (the global npm install is the real target).
 */
const ROOT = process.env.PI_PATCH_ROOT || "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent";

/** Scratch dir for the probes. Created, used and removed by this script. */
const PROBE_DIR = "/tmp/pi-video-probe";

const LOG = "[pi-video-patch]";

function die(message) {
  console.error(`${LOG} FATAL: ${message}`);
  process.exit(1);
}

function warn(message) {
  console.warn(`${LOG} WARNING: ${message}`);
}

/**
 * Every patch below appends a third literal instead of reordering, so the anchor is a
 * prefix of its replacement and a plain `count(anchor)` stays non-zero after a
 * successful patch. countUnpatched() is what makes "0 anchors left" and
 * "N patched strings" two independent, meaningful assertions.
 */
function countAll(text, needle) {
  let count = 0;
  let index = 0;
  for (;;) {
    const at = text.indexOf(needle, index);
    if (at === -1) return count;
    count++;
    index = at + needle.length;
  }
}

function countUnpatched(text, anchor, patched) {
  let count = 0;
  let index = 0;
  for (;;) {
    const at = text.indexOf(anchor, index);
    if (at === -1) return count;
    if (text.startsWith(patched, at)) index = at + patched.length;
    else {
      count++;
      index = at + anchor.length;
    }
  }
}

/**
 * pi-ai is a SIBLING of pi-coding-agent in current npm layouts and used to be nested
 * inside its node_modules. Both are probed; the first existing path wins.
 */
function piAiRoot() {
  const candidates = [
    path.join(ROOT, "..", "pi-ai"),
    path.join(ROOT, "node_modules", "@earendil-works", "pi-ai"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  return null;
}

/**
 * Discovery needle for the bundle chunk: the constant's NAME, not its value. Discovery
 * has to find the file whether it is patched or not, or re-running this script on an
 * already-patched install would die here instead of reaching the idempotency check in
 * applyPatchToFile — which is exactly the case the header promises is a no-op (and the
 * case that matters when someone re-runs /opt/pi-video-read/pi-video-input-patch.cjs by hand).
 * The count assertions inside applyPatchToFile are what pin the actual VALUE.
 */
const BUNDLE_DISCOVERY = "MODEL_INPUT_MODALITIES=";

/**
 * Find the bundle chunk(s) that inline the modality list. The chunk filename is a
 * content hash that changes with every pi release, so it is never hardcoded — the
 * constant name is. Exactly one file must match: zero means pi moved (fatal for a
 * required patch), more than one means the name is not as specific as it looks and
 * patching all of them would be a guess.
 */
function discoverBundleChunks() {
  const dir = path.join(ROOT, "dist", "bundle", "chunks");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    die(`cannot read ${dir}: ${error.message}`);
  }
  const hits = names.filter((name) => {
    if (!name.endsWith(".js")) return false;
    try {
      return fs.readFileSync(path.join(dir, name), "utf8").includes(BUNDLE_DISCOVERY);
    } catch {
      return false;
    }
  });
  if (hits.length === 0) {
    die(
      `no file under ${dir} mentions ${BUNDLE_DISCOVERY}.\n` +
        "Either pi renamed/restructured the constant (grep the chunks for `MODEL_INPUT_MODALITIES`, " +
        "or for how `input` is validated now) or the modality list moved out of the bundle " +
        "altogether. Do not weaken this check: an unpatched bundle rejects models.json wholesale.",
    );
  }
  if (hits.length > 1) {
    die(
      `${hits.length} bundle chunks mention ${BUNDLE_DISCOVERY} (${hits.join(", ")}); ` +
        "expected exactly 1. Inspect them before widening this: the name may no longer be " +
        "specific to the modality list.",
    );
  }
  return [path.join(dir, hits[0])];
}

/**
 * The patches. `required: true` -> anchor miss is a build failure; `required: false`
 * -> warn and skip (types only). `files()` resolves the target file(s) at run time, so
 * content-hashed chunk names and moved dependencies are handled by discovery rather
 * than by a stale literal path. `expected` is the occurrence count per file in
 * PINNED_VERSION. Note the built-in model catalog writes `input:["text","image"]` as
 * plain ARRAY data and never mentions the constant, so these anchors cannot touch it.
 */
const PATCHES = [
  {
    required: true,
    expected: 1,
    anchor: 'MODEL_INPUT_MODALITIES=["text","image"]',
    patched: 'MODEL_INPUT_MODALITIES=["text","image","video"]',
    files: () => discoverBundleChunks(),
    why: "minified bundle: the modality list the `pi` binary validates models.json against",
  },
  {
    required: true,
    expected: 1,
    file: () => {
      const root = piAiRoot();
      return root ? path.join(root, "dist/providers/model-schema.js") : null;
    },
    anchor: 'export const MODEL_INPUT_MODALITIES = ["text", "image"];',
    patched: 'export const MODEL_INPUT_MODALITIES = ["text", "image", "video"];',
    why: "pi-ai's unminified schema module: the list pi's SDK path imports via dist/core/pi-ai-schemas.js",
  },
  {
    required: false,
    expected: 1,
    file: () => {
      const root = piAiRoot();
      return root ? path.join(root, "dist/providers/model-schema.d.ts") : null;
    },
    anchor: 'readonly ["text", "image"];',
    patched: 'readonly ["text", "image", "video"];',
    // pi-video-read keeps its own narrow cast anyway, so the extension still
    // typechecks against a stock (unpatched) pi.
    why: "types only: ModelInputModality is Static<typeof ModelInputModalitySchema>, so this tuple is the exported type",
  },
];

function applyPatch(patch) {
  const files = patch.files ? patch.files() : [patch.file && (typeof patch.file === "function" ? patch.file() : patch.file)];
  const describe = `${files.map((f) => (f ? path.relative(path.dirname(ROOT), f) || path.basename(f) : "<unresolved>")).join(", ")} (${patch.expected}x, ${patch.required ? "required" : "types-only"}): ${patch.why}`;

  const unresolved = files.filter((f) => !f);
  if (unresolved.length) {
    const message =
      `${describe}: could not locate the target file. Looked for pi-ai at ` +
      `${path.join(ROOT, "..", "pi-ai")} and ${path.join(ROOT, "node_modules", "@earendil-works", "pi-ai")}.`;
    if (!patch.required) {
      warn(message);
      return "skipped";
    }
    die(message);
  }

  let outcome = "skipped";
  for (const file of files) {
    const one = applyPatchToFile(patch, file, describe);
    // A hard failure inside applyPatchToFile has already exited; here just aggregate.
    if (one === "patched") outcome = "patched";
    else if (one === "already" && outcome !== "patched") outcome = "already";
  }
  return outcome;
}

function applyPatchToFile(patch, file, describe) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const message = `${describe}: cannot read ${file}: ${error.message}. Is ROOT right (PI_PATCH_ROOT=${process.env.PI_PATCH_ROOT || `(unset, using ${ROOT})`})?`;
    if (!patch.required) {
      warn(message);
      return "skipped";
    }
    die(message);
  }

  const before = countUnpatched(text, patch.anchor, patch.patched);
  const already = countAll(text, patch.patched);
  if (before === 0 && already === patch.expected) {
    console.log(`${LOG} already patched: ${describe}`);
    return "already";
  }
  if (before !== patch.expected) {
    const tail = patch.required
      ? "pi's internals moved. Re-verify the anchors against the new version (see the " +
        "RE-VERIFYING section in this file's header) and update this script, the Dockerfile " +
        "pin and the version assert together. Skipping it is NOT an option for the .js patches: " +
        "an unpatched pi rejects models.json wholesale, which drops every declared model."
      : "This one is types-only, so the build continues — the two .js patches above are what " +
        "make \"video\" work at runtime. Re-anchor it when you next touch pi, so the SDK's " +
        "declared types stop claiming that a value the runtime can produce is impossible.";
    const message =
      `${describe}: found ${before} unpatched and ${already} already-patched occurrence(s), ` +
      `expected ${patch.expected} unpatched. Anchor was:\n  ${patch.anchor}\n` + tail;
    if (!patch.required) {
      warn(message);
      return "skipped";
    }
    die(message);
  }

  try {
    fs.writeFileSync(file, text.split(patch.anchor).join(patch.patched));
  } catch (error) {
    // Almost always EACCES: the global npm install is root-owned, so this step has to
    // run as root, i.e. before `USER node` in the Dockerfile.
    const message = `${describe}: cannot write ${file}: ${error.message}. The global pi install is root-owned — this step must run as root, before \`USER node\`.`;
    if (!patch.required) {
      warn(message);
      return "skipped";
    }
    die(message);
  }

  // Re-read from disk: assert the write landed and that nothing is left half-patched.
  const after = fs.readFileSync(file, "utf8");
  const left = countUnpatched(after, patch.anchor, patch.patched);
  const got = countAll(after, patch.patched);
  if (left !== 0 || got !== patch.expected) {
    const message = `${describe}: post-write verification failed (${left} unpatched, ${got} patched, expected 0/${patch.expected}) — the file was written but is not in the expected state`;
    if (!patch.required) {
      // Types-only: keep going, but say so loudly rather than calling this a skip.
      warn(message);
      return "skipped";
    }
    die(message);
  }
  console.log(`${LOG} patched: ${describe}`);
  return "patched";
}

/**
 * Probe models.json. `"video"` is the thing under test; the baseUrl points at the
 * discard port (9), nothing listens there, and the run is `--offline`, so the probe
 * cannot reach the network or hang on a connect timeout.
 */
function writeProbeModels() {
  fs.rmSync(PROBE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  const modelsPath = path.join(PROBE_DIR, "models.json");
  fs.writeFileSync(
    modelsPath,
    JSON.stringify(
      {
        providers: {
          videoprobe: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            apiKey: "probe",
            models: [{ id: "probe-model", input: ["text", "image", "video"], contextWindow: 1000, maxTokens: 100 }],
          },
        },
      },
      null,
      2,
    ),
  );
  return modelsPath;
}

/**
 * Probe 1: the BUNDLE, through the same code path a real `pi --list-models` takes.
 * This is the one that matters — patching only dist/core would otherwise look fine
 * while the shipped binary still rejects the file. `--list-models` exits 0 even when
 * models.json failed to load (the schema error only reaches stderr as a warning), so
 * the assertion is on the OUTPUT, never on the exit code.
 */
function probeBundle(modelsPath) {
  const cli = path.join(ROOT, "dist/bundle/cli.js");
  const result = spawnSync(
    // `timeout` guards against a hung pi stalling the image build; spawnSync itself
    // would only kill the direct child, not whatever pi might fork.
    "timeout",
    ["60", process.execPath, cli, "--offline", "--list-models", "probe"],
    {
      cwd: PROBE_DIR,
      // Isolated agent dir: the probe must not see, or be poisoned by, the real
      // ~/.pi/agent (or the repo's own .pi/agent when run inside a container).
      env: { ...process.env, PI_CODING_AGENT_DIR: PROBE_DIR, PI_OFFLINE: "1" },
      encoding: "utf8",
    },
  );
  if (result.error) {
    die(`probe could not run ${cli}: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const schemaError = output.includes("Invalid models.json schema");
  const listed = output.includes("probe-model");
  if (schemaError || !listed) {
    console.error(output);
    die(
      `bundle probe failed (schemaError=${schemaError}, probeModelListed=${listed}, exit=${result.status}). ` +
        "The bundle's models.json schema still rejects \"video\" — grep dist/bundle/chunks/*.js " +
        "for MODEL_INPUT_MODALITIES and see how the modality list is defined now " +
        "(the chunk name is a content hash and changes with every pi release).",
    );
  }
  console.log(`${LOG} probe ok: bundle lists a model declared with input ["text","image","video"]`);
}

/**
 * Probe 2: the SDK copy, by importing dist/core/model-config.js and calling the real
 * ModelConfig.load(). Importing also proves the patch did not break the module's
 * syntax, and that the typebox compile succeeds with three literals.
 */
function probeSdk(modelsPath) {
  const moduleUrl = pathToFileURL(path.join(ROOT, "dist/core/model-config.js")).href;
  const script = [
    `import { ModelConfig } from ${JSON.stringify(moduleUrl)};`,
    `const config = await ModelConfig.load(${JSON.stringify(modelsPath)});`,
    "console.log(JSON.stringify({ error: config.getError() ?? null, providers: config.getProviderIds() }));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: PROBE_DIR,
    env: process.env,
    encoding: "utf8",
  });
  if (result.error) {
    die(`probe could not import dist/core/model-config.js: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  let parsed = null;
  try {
    parsed = JSON.parse(String(result.stdout ?? "").trim());
  } catch {
    parsed = null;
  }
  if (result.status !== 0 || !parsed || parsed.error !== null || !parsed.providers?.includes("videoprobe")) {
    console.error(output);
    die(`SDK-copy probe failed (exit=${result.status}, stdout=${JSON.stringify(result.stdout)}).`);
  }
  console.log(`${LOG} probe ok: ModelConfig.load() (dist/core) accepts input ["text","image","video"]`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const packageJsonPath = path.join(ROOT, "package.json");
let installedVersion;
try {
  installedVersion = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")).version;
} catch (error) {
  die(`cannot read ${packageJsonPath}: ${error.message}`);
}
if (installedVersion !== PINNED_VERSION) {
  die(
    `installed pi is ${String(installedVersion)} but these anchors are written against ${PINNED_VERSION}. ` +
      "Do not let this step slide: re-verify every anchor in PATCHES against the new dist " +
      "(grep for the old anchor, count the hits), update this script and the Dockerfile pin, " +
      "and re-run. An unpatched pi rejects models.json wholesale — every model declared in " +
      "the file vanishes at runtime, with only a stderr warning to say why.",
  );
}
console.log(`${LOG} pi ${installedVersion} at ${ROOT}`);

const summary = { patched: 0, already: 0, skipped: 0 };
for (const patch of PATCHES) {
  summary[applyPatch(patch)] += 1;
}

const modelsPath = writeProbeModels();
try {
  probeBundle(modelsPath);
  probeSdk(modelsPath);
} finally {
  // Keep the image (and the machine this is debugged on) clean. A failing probe calls
  // die(), and process.exit() skips this block — so on failure the probe dir survives,
  // which is exactly what you want to look at.
  fs.rmSync(PROBE_DIR, { recursive: true, force: true });
}

console.log(
  `${LOG} done: ${summary.patched} patched, ${summary.already} already patched, ${summary.skipped} skipped (types-only misses are fine)`,
);
