import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  accessTokenFor,
  allCappedMessage,
  cacheSaysFableCapped,
  capOptionsMessage,
  chooseSlug,
  detectQuotaExhaustion,
  isHealthy,
  listSlugs,
  markFableLimited,
  markRateLimited,
  nextHealthySlug,
  probeAccount,
  type RequiredWindow,
  rotationEnabled,
  storeAvailable,
} from "./account-rotation.js";
import { resolveSpawnEnvDetailed } from "./aiops-env.js";
import { log } from "./logger.js";
import { dropPin, pinnedSlugFor, recordSessionSlug } from "./slug-pins.js";

/**
 * Provider-agnostic agent layer.
 *
 * Every supported backend is an *agentic coding CLI* — it can read/write files
 * and run commands in a working directory, which is what makes the bridge
 * useful (a plain chat API can't touch your machine). They all share one shape:
 * spawn a binary, feed it a prompt non-interactively, read the result. So each
 * provider is just a declarative spec; the runner below is generic.
 */

export interface RunOpts {
  cwd: string;
  resumeSessionId?: string;
  model?: string;
  /** Receives a cancel handle right after spawn. cancel() kills the whole
   *  process tree (same mechanism as the timeout) and resolves the run
   *  with { isError:true, cancelled:true }, salvaging sessionId. */
  onSpawn?: (handle: { cancel: (reason?: string) => void; pid?: number }) => void;
  /** Receives synthesized progress summaries while the run streams. Only fires
   *  when the provider has a progressFromEvent mapper; enabling it switches
   *  claude to stream-json output (see build()). */
  onProgress?: (ev: ProgressEvent) => void;
  /** Human-readable origin (chat name) stamped into the spawned CLI's env as
   *  AIOPS_LABEL so control-plane surfaces can tag the session. Optional —
   *  omitted, the spawn still carries AIOPS_SOURCE/AIOPS_MANAGED markers. */
  label?: string;
}

/** One synthesized progress line — text only, never raw JSON/base64. */
export interface ProgressEvent {
  kind: "tool" | "text";
  summary: string;
}

export interface RunResult {
  text: string;
  /** Opaque id to resume the conversation, if the provider supports it. */
  sessionId?: string;
  isError: boolean;
  costUsd?: number;
  /** The run hit the hard timeout and the process tree was killed. */
  timedOut?: boolean;
  /** Externally cancelled via the onSpawn handle — process tree was killed. */
  cancelled?: boolean;
  /**
   * The stored resume id was stale (provider lost the session) and the task
   * was re-run fresh — the caller should drop its stored sessionId.
   */
  resetSession?: boolean;
  /**
   * Set by parse() ONLY for a CLI-level resume failure (no valid result
   * envelope). Never derived from the model's own output text — a task whose
   * result merely mentions "session not found" must not be re-run (it may
   * already have executed side effects).
   */
  staleSession?: boolean;
}

/** CLI diagnostics that mean the stored --resume id no longer exists.
 * "no rollout found" is codex's phrasing for a missing thread. */
const STALE_SESSION_RE = /no conversation found|no rollout found|session.*not found|invalid.*session/i;

/**
 * Pull the final result out of stream-json output (`--output-format
 * stream-json`, or a claude version that emits an event array/NDJSON instead
 * of the single json envelope). Without this the envelope scan finds no
 * `{...,"result"}` line and the caller used to dump the ENTIRE raw stream —
 * system-init events, the whole tools list, base64 blobs — into WhatsApp.
 */
function extractResultEvent(out: string): { text: string; sessionId?: string; isError: boolean; costUsd?: number; staleSession?: boolean } | undefined {
  const consider = (ev: any) => {
    if (!ev || typeof ev !== "object") return undefined;
    if (typeof ev.result === "string" || ev.type === "result") {
      const isError = Boolean(ev.is_error) || ev.subtype === "error" || ev.subtype === "error_max_turns";
      // A stale --resume in STREAM mode exits 0 and reports the failure only
      // inside the result event's `errors` array (verified live 2026-07-20:
      // {"subtype":"error_during_execution","is_error":true,"errors":["No
      // conversation found with session ID: …"]}). The exit-code-gated stderr
      // check below never sees it, so the dead id was retried forever and the
      // chat got "(no text result)" for every message. Detect it HERE, off the
      // event's own error text, so the runner drops the id and retries fresh.
      const errText = Array.isArray(ev.errors) ? ev.errors.join(" ") : "";
      return {
        text: typeof ev.result === "string" && ev.result
          ? ev.result
          : (errText || "(no text result)"),
        sessionId: ev.session_id,
        isError,
        costUsd: ev.total_cost_usd,
        staleSession: isError && STALE_SESSION_RE.test(errText),
      };
    }
    return undefined;
  };
  // Whole stdout as one JSON value (array of events, or a single object).
  try {
    const parsed = JSON.parse(out);
    if (Array.isArray(parsed)) {
      for (let i = parsed.length - 1; i >= 0; i--) {
        const r = consider(parsed[i]);
        if (r) return r;
      }
    } else {
      const r = consider(parsed);
      if (r) return r;
    }
  } catch {
    /* not a single JSON value — try NDJSON below */
  }
  // NDJSON: one event object per line; scan from the end for the result event.
  for (const line of out.split("\n").reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const r = consider(JSON.parse(t));
      if (r) return r;
    } catch {
      /* not this line */
    }
  }
  return undefined;
}

interface BuiltCall {
  args: string[];
  /** Optional prompt bytes to write to stdin and close immediately. */
  stdin?: string;
  parse: (o: { stdout: string; stderr: string; code: number | null }) => RunResult;
  /** Optional cleanup (e.g. temp files) run after parsing. */
  cleanup?: () => void;
}

interface ProviderSpec {
  name: string;
  bin: string;
  /** Whether resumeSessionId is honored. */
  supportsResume: boolean;
  /** One-liner shown in /use help. */
  blurb: string;
  /** argv/output changes when the caller wants live progress (stream:true). */
  build: (task: string, opts: { model?: string; resumeSessionId?: string; stream?: boolean }) => BuiltCall;
  /** Map one parsed NDJSON event to a progress summary; undefined = ignore.
   *  MUST synthesize text only — never return raw JSON/base64. */
  progressFromEvent?: (ev: unknown) => ProgressEvent | undefined;
}

// ── Provider presets ────────────────────────────────────────────────────────

const claude: ProviderSpec = {
  name: "claude",
  bin: "claude",
  supportsResume: true,
  blurb: "Anthropic Claude Code — full session continuity + cost reporting",
  build(task, { model, resumeSessionId, stream }) {
    const streaming = Boolean(stream);
    // stream-json requires --verbose alongside -p; otherwise identical argv.
    const args = streaming
      ? ["-p", task, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]
      : ["-p", task, "--output-format", "json", "--dangerously-skip-permissions"];
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return {
      args,
      parse: (o) => {
        if (streaming) {
          // Stream mode: the reverse line scan below false-matches intermediate
          // events (every one carries a string session_id), so NEVER run it.
          // Only a real result event is a valid reply.
          const fromEvents = extractResultEvent(o.stdout.trim());
          if (fromEvents) return fromEvents;

          // No result event (the fake-success bug): salvage the session id from
          // the last event that carries one (id only, never its text), and
          // return a capped diagnostic — not the raw NDJSON stream.
          let sessionId: string | undefined;
          for (const line of o.stdout.trim().split("\n").reverse()) {
            const t = line.trim();
            if (!t.startsWith("{")) continue;
            try {
              const j = JSON.parse(t);
              if (j && typeof j.session_id === "string") {
                sessionId = j.session_id;
                break;
              }
            } catch {
              /* not this line */
            }
          }
          // Prefer stderr; a stream-json stdout blob must never reach the chat.
          const stderr = o.stderr.trim();
          const diag = stderr || o.stdout.trim().slice(0, 400);
          return {
            text: diag
              ? `⚠️ Couldn't parse the agent's reply (exit ${o.code}). First bytes:\n${diag.slice(0, 400)}`
              : `claude exited with code ${o.code}`,
            isError: true,
            ...(sessionId ? { sessionId } : {}),
            // A stale --resume id is a CLI-level diagnostic printed to STDERR.
            // NEVER derive it from the model's own stream output — tool results,
            // greps and 404s can contain "not found"/"no ... session" and would
            // false-match here, silently re-running a task that already executed
            // side effects (the invariant documented on RunResult.staleSession).
            staleSession: o.code !== 0 && STALE_SESSION_RE.test(stderr),
          };
        }
        // The CLI can print stray lines around the JSON payload; scan from the
        // LAST line backwards for something that parses with the expected
        // result/session_id shape, and only fall back to raw text if nothing does.
        const lines = [o.stdout.trim(), ...o.stdout.trim().split("\n").reverse()];
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith("{")) continue;
          try {
            const j = JSON.parse(t);
            if (j && (typeof j.result === "string" || typeof j.session_id === "string")) {
              return {
                text: j.result ?? "(no text result)",
                sessionId: j.session_id,
                isError: Boolean(j.is_error),
                costUsd: j.total_cost_usd,
              };
            }
          } catch {
            /* not this line */
          }
        }
        // stream-json / event-array output — extract the real result event
        // instead of dumping the raw stream to the chat.
        const fromEvents = extractResultEvent(o.stdout.trim());
        if (fromEvents) return fromEvents;

        // Genuine parse failure. NEVER forward raw stdout: a multi-KB
        // stream-json blob (system-init + tools list + base64) once flooded
        // WhatsApp. Plain non-JSON text is a safe result; anything JSON-shaped
        // gets a short, capped diagnostic instead.
        const raw = (o.stdout.trim() || o.stderr.trim());
        const jsonish = raw.startsWith("{") || raw.startsWith("[");
        const text =
          o.code === 0 && raw && !jsonish
            ? raw
            : raw
              ? `⚠️ Couldn't parse the agent's reply (exit ${o.code}). First bytes:\n${raw.slice(0, 400)}`
              : `claude exited with code ${o.code}`;
        return {
          text,
          isError: o.code !== 0,
          // Only this non-JSON fallback branch (a CLI diagnostic, not the
          // model's result) may flag a stale --resume id.
          staleSession: o.code !== 0 && STALE_SESSION_RE.test(raw),
        };
      },
    };
  },
  // claude stream-json: assistant events carry a message.content block array.
  progressFromEvent(ev) {
    const e = ev as any;
    if (!e || e.type !== "assistant") return undefined;
    const content = e.message?.content;
    if (!Array.isArray(content)) return undefined;
    const tools: string[] = [];
    let textConcat = "";
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use" && typeof block.name === "string") {
        const input = block.input && typeof block.input === "object" ? block.input : {};
        tools.push(describeToolUse(block.name, input));
      } else if (block.type === "text" && typeof block.text === "string") {
        textConcat += block.text;
      }
      // thinking / other blocks are intentionally ignored (no chat noise).
    }
    if (tools.length) return { kind: "tool", summary: tools.join(" · ").slice(0, 200) };
    const t = textConcat.trim();
    if (t) return { kind: "text", summary: t.slice(0, 100) };
    return undefined;
  },
};

/** Human-intent phrasing for progress lines (Mark, 2026-07-25): what it's
 * DOING, never raw commands — and never absolute paths (basename only). */
export function describeToolUse(name: string, input: any): string {
  const base = (p: unknown) => {
    const b = basename(String(p ?? ""));
    return b || "files";
  };
  if (name === "Read" || name === "NotebookRead")
    return input?.file_path ? `reading ${base(input.file_path)}` : "reading files";
  if (name === "Edit" || name === "Write" || name === "NotebookEdit")
    return input?.file_path ? `editing ${base(input.file_path)}` : "editing files";
  if (name === "Bash") {
    const first = String(input?.command ?? "").trim().split(/\s+/)[0] ?? "";
    return first ? `running ${base(first)}` : "running commands";
  }
  if (name === "Grep" || name === "Glob") return "searching the code";
  if (name === "WebFetch" || name === "WebSearch") return "reading the web";
  if (name === "Task" || name === "Agent") return "delegating a subtask";
  if (name === "TodoWrite") return "planning";
  return `using ${name}`;
}

const codex: ProviderSpec = {
  name: "codex",
  bin: "codex",
  supportsResume: true,
  blurb: "OpenAI Codex CLI — resumable sessions (run `codex login` first)",
  build(task, { model, resumeSessionId }) {
    // Random suffix: same-pid-same-millisecond concurrent tasks must not
    // share (and clobber) one temp file.
    const outFile = join(tmpdir(), `codex-last-${process.pid}-${randomUUID()}.txt`);
    const flags = [
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-o",
      outFile,
    ];
    if (model) flags.push("-m", model);
    // Codex documents `-` as "read the prompt from stdin". This avoids argv
    // length limits and keeps live WhatsApp transcripts out of process lists;
    // runOnce writes the bytes and closes stdin immediately (the missing EOF
    // was the cause of the 2026-07-10 30-minute @codex hang).
    const args = resumeSessionId
      ? ["exec", "resume", ...flags, resumeSessionId, "-"]
      : ["exec", ...flags, "-"];
    return {
      args,
      stdin: task,
      parse: (o) => {
        let fileText = "";
        try {
          fileText = readFileSync(outFile, "utf8").trim();
        } catch {
          /* file may be absent on error */
        }
        let sessionId: string | undefined;
        let errMsg: string | undefined;
        for (const line of o.stdout.split("\n")) {
          const t = line.trim();
          if (!t.startsWith("{")) continue;
          try {
            const e = JSON.parse(t);
            if (e.type === "thread.started" && e.thread_id) sessionId = e.thread_id;
            if (e.type === "error" && e.message) errMsg = e.message;
          } catch {
            /* non-JSON log line */
          }
        }
        const text = fileText || errMsg || o.stderr.trim() || `codex exited with code ${o.code}`;
        return {
          text,
          sessionId,
          isError: o.code !== 0 || Boolean(errMsg),
          // Only the CLI's own diagnostics (its error event, or — when the run
          // died before producing any task output — its stderr) may flag a
          // stale resume id; never the outFile task output.
          staleSession: Boolean(
            (errMsg && STALE_SESSION_RE.test(errMsg)) ||
              (!fileText && o.code !== 0 && STALE_SESSION_RE.test(o.stderr)),
          ),
        };
      },
      cleanup: () => {
        try {
          unlinkSync(outFile);
        } catch {
          /* already gone */
        }
      },
    };
  },
  // codex --json stdout is already NDJSON; summarize completed items only.
  progressFromEvent(ev) {
    const e = ev as any;
    if (!e || e.type !== "item.completed" || !e.item || typeof e.item !== "object") return undefined;
    const item = e.item;
    if (item.type === "command_execution" && item.command != null) {
      return { kind: "tool", summary: describeToolUse("Bash", { command: String(item.command) }) };
    }
    if (item.type === "file_change" || item.type === "patch") {
      return { kind: "tool", summary: "editing files" };
    }
    return undefined;
  },
};

/** Plain stdout-to-text providers (no resumable session id exposed). */
function plainTextSpec(name: string, bin: string, blurb: string, modelFlag: string): ProviderSpec {
  return {
    name,
    bin,
    supportsResume: false,
    blurb,
    build(task, { model }) {
      const args = ["-p", task, "--yolo"];
      if (model) args.push(modelFlag, model);
      return {
        args,
        parse: (o) => ({
          text: o.stdout.trim() || o.stderr.trim() || `${name} exited with code ${o.code}`,
          isError: o.code !== 0,
        }),
      };
    },
  };
}

const gemini = plainTextSpec(
  "gemini",
  "gemini",
  "Google Gemini CLI — stateless per message (no session resume)",
  "-m",
);
const grok = plainTextSpec(
  "grok",
  "grok",
  "xAI Grok CLI — stateless; flags are best-effort, may need tuning",
  "-m",
);

const SPECS: Record<string, ProviderSpec> = { claude, codex, gemini, grok };

// ── Generic runner ───────────────────────────────────────────────────────────

/** Is a binary present on PATH? (Checks installed, not authenticated.) */
function onPath(bin: string): boolean {
  const which = process.platform === "win32" ? "where" : "which";
  try {
    return spawnSync(which, [bin], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/**
 * Windows: npm installs CLIs as .cmd/.ps1 shims, and child_process.spawn with
 * shell:false cannot execute .cmd/.bat (only .exe) — it hard-errors. Resolve
 * the real target via `where`; a .cmd/.bat shim must be run through cmd.exe.
 */
function resolveWinBin(bin: string): string | undefined {
  try {
    const r = spawnSync("where", [bin], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) return undefined;
    return r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
  } catch {
    return undefined;
  }
}

export interface Provider {
  name: string;
  bin: string;
  supportsResume: boolean;
  blurb: string;
  available(): boolean;
  run(task: string, opts: RunOpts, timeoutMs: number): Promise<RunResult>;
}

function runOnce(
  spec: ProviderSpec,
  task: string,
  opts: RunOpts,
  timeoutMs: number,
  resumeSessionId: string | undefined,
  spawnEnv: NodeJS.ProcessEnv,
): Promise<RunResult> {
  // Streaming is only meaningful when the caller wants progress AND the spec
  // knows how to map events; otherwise argv stays byte-identical to json mode.
  const stream = Boolean(opts.onProgress) && Boolean(spec.progressFromEvent);
  const call = spec.build(task, { model: opts.model, resumeSessionId, stream });
  return new Promise<RunResult>((resolve) => {
    const isWin = process.platform === "win32";
    // Unix: detached gives the child its own process group, so on timeout we
    // can kill the whole tree (agent CLIs spawn grandchildren that a plain
    // child.kill leaves orphaned and still running). Windows has no process
    // groups in that sense — spawn attached and let taskkill /T walk the tree.
    // Windows: a .cmd/.bat npm shim can't be spawned directly (shell:false);
    // run it via cmd.exe, keeping args as an array (no string interpolation).
    let bin = spec.bin;
    let args = call.args;
    if (isWin) {
      const resolved = resolveWinBin(spec.bin);
      if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
        bin = "cmd.exe";
        args = ["/d", "/s", "/c", resolved, ...call.args];
      } else if (resolved) {
        bin = resolved;
      }
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      // Resolved per-spawn (control plane → pointer file → ambient) so a
      // login/account switch done anywhere heals the very next task — never
      // the boot-time snapshot. See src/aiops-env.ts.
      env: spawnEnv,
      detached: !isWin,
      windowsHide: true,
      // Providers with explicit stdin receive a pipe that we close below;
      // argv-only providers get /dev/null / NUL rather than an open pipe.
      stdio: [call.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (call.stdin !== undefined && child.stdin) {
      // A CLI can reject flags/auth and exit before consuming a large prompt.
      // Swallow the resulting pipe error into the normal provider diagnostic;
      // an unhandled EPIPE on this stream would otherwise crash the daemon.
      child.stdin.on("error", (err) => {
        stderr += `stdin: ${err.message}\n`;
      });
      child.stdin.end(call.stdin);
    }
    let settled = false;
    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      call.cleanup?.();
      resolve(r);
    };
    // Shared kill path for both the timeout and an external cancel: salvage the
    // opaque resume id from partial output, tree-kill the child, then finish.
    // The `settled` no-op protection in finish makes a late/double call safe.
    const killAndFinish = (text: string, flags: { timedOut?: boolean; cancelled?: boolean }) => {
      // Codex emits `thread.started` near the beginning of its JSONL stream.
      // Preserve that id before killing a genuinely long run so the next
      // WhatsApp request can resume the same thread. The final text still wins;
      // only the opaque resume id is recovered from partial output.
      let sessionId: string | undefined;
      try {
        sessionId = call.parse({ stdout, stderr, code: null }).sessionId;
      } catch {
        /* partial provider output may not be parseable yet */
      }
      try {
        if (isWin && child.pid) {
          // taskkill /T /F kills the whole child process tree.
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } else if (child.pid) {
          process.kill(-child.pid, "SIGKILL"); // whole process group
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
      finish({
        text,
        isError: true,
        ...flags,
        ...(sessionId ? { sessionId } : {}),
      });
    };
    const timer = setTimeout(
      () => killAndFinish(`Task timed out after ${timeoutMs / 1000}s and was killed.`, { timedOut: true }),
      timeoutMs,
    );
    // Hand the caller a cancel handle: same tree-kill, resolves cancelled:true.
    opts.onSpawn?.({
      cancel: (reason) => killAndFinish(reason ?? "Task was cancelled.", { cancelled: true }),
      pid: child.pid,
    });
    // When progress is wanted, split stdout into complete NDJSON lines and map
    // each to a synthesized summary. Failures (non-JSON, throwing cb) are
    // swallowed — progress must never break the run.
    const wantProgress = Boolean(opts.onProgress) && Boolean(spec.progressFromEvent);
    let lineBuf = "";
    child.stdout?.on("data", (d) => {
      const s = d.toString();
      stdout += s;
      if (!wantProgress) return;
      lineBuf += s;
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const ev = JSON.parse(line);
          const p = spec.progressFromEvent!(ev);
          if (p) opts.onProgress!(p);
        } catch {
          /* not JSON / cb error — never break the run */
        }
      }
    });
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) =>
      finish({
        text: `Failed to launch \`${spec.bin}\`: ${err.message}. Is it installed and on PATH?`,
        isError: true,
      }),
    );
    child.on("close", (code) => finish(call.parse({ stdout, stderr, code })));
  });
}

export function getProvider(name: string): Provider | undefined {
  const spec = SPECS[name];
  if (!spec) return undefined;
  return {
    name: spec.name,
    bin: spec.bin,
    supportsResume: spec.supportsResume,
    blurb: spec.blurb,
    available: () => onPath(spec.bin),
    run: async (task, opts, timeoutMs) => {
      // Only thread the resume id to providers that support it.
      const resumeSessionId = spec.supportsResume ? opts.resumeSessionId : undefined;
      // Resume affinity (Phase 3): a resumed session's jsonl lives in the
      // account it was BORN on — pin the credential resolution to that slug
      // so an account switch between turns can't fork/lose the conversation.
      const pinnedSlug = pinnedSlugFor(resumeSessionId);

      // Tool calls observed this attempt, and whether they are observable AT
      // ALL. With the progress rail off (PROGRESS_INTERVAL_SECONDS=0) claude
      // runs in plain json mode and emits no events, so a zero count would be
      // meaningless — it must never be read as "no side effects happened".
      const toolsObservable = Boolean(opts.onProgress) && Boolean(spec.progressFromEvent);
      let toolCallsSeen = 0;
      const runOpts: RunOpts = toolsObservable
        ? {
            ...opts,
            onProgress: (ev: ProgressEvent) => {
              if (ev.kind === "tool") toolCallsSeen++;
              opts.onProgress!(ev);
            },
          }
        : opts;

      // One attempt = the run plus its stale --resume recovery. A stale id
      // (provider lost/expired the session) retries ONCE fresh and tells the
      // caller to drop its stored session id. Gated on the parse-level
      // staleSession flag, never on the result text itself.
      const runAttempt = async (env: NodeJS.ProcessEnv, modelOverride?: string): Promise<RunResult> => {
        toolCallsSeen = 0;
        const attemptOpts = modelOverride ? { ...runOpts, model: modelOverride } : runOpts;
        const first = await runOnce(spec, task, attemptOpts, timeoutMs, resumeSessionId, env);
        if (first.isError && !first.timedOut && !first.cancelled && resumeSessionId && first.staleSession) {
          const retry = await runOnce(spec, task, attemptOpts, timeoutMs, undefined, env);
          return { ...retry, resetSession: true };
        }
        return first;
      };

      // Account auto-rotation is CLAUDE-ONLY and needs a real multi-account
      // store. Everything else (codex/gemini/grok) takes the original path
      // below, byte-for-byte unchanged.
      const rotate = spec.name === "claude" && storeAvailable() && rotationEnabled();

      if (!rotate) {
        // Resolve the credential env fresh for THIS spawn (150ms-bounded, never
        // throws); the stale-resume retry reuses it — same task, same account.
        const resolved = await resolveSpawnEnvDetailed(spec.name, {
          label: opts.label,
          pinnedSlug,
        });
        if (pinnedSlug && resolved.slug !== pinnedSlug) {
          // The pinned account no longer resolves (deleted/dead slug): this run
          // fell back to the active account, so forget the dead pin — the
          // result below re-pins to whichever account actually served it.
          dropPin(resumeSessionId);
        }
        const r = await runAttempt(resolved.env);
        if (r.sessionId && resolved.slug) recordSessionSlug(r.sessionId, resolved.slug);
        return r;
      }

      /**
       * Build the spawn env for one account. resolveSpawnEnvDetailed runs
       * FIRST on purpose: the AI Ops control-plane hop inside it JIT-refreshes
       * the active account's credential file, so anything we read afterwards
       * is already fresh.
       *
       * `slug` is only honored when resolution actually CONFIRMS it. If the
       * control plane / pointer file returned something else (or nothing), the
       * spawn is running on an account we cannot name — so we report no slug,
       * which makes the caller refuse to pin it and refuse to rotate on it.
       *
       * Activation is per-spawn env injection: CLAUDE_CODE_OAUTH_TOKEN on the
       * child only. We never swap ~/.claude/.credentials.json and never move
       * the ~/.claude-accounts/active pointer — no global side effects.
       */
      const buildAttempt = async (want: string | undefined) => {
        const resolved = await resolveSpawnEnvDetailed(spec.name, {
          label: opts.label,
          ...(want ? { pinnedSlug: want } : {}),
        });
        const slug = want ? (resolved.slug === want ? want : undefined) : resolved.slug;
        if (want && !slug) {
          log.warn(
            `account-rotation: requested account ${want} did not resolve (got ${resolved.slug ?? "nothing"}) — ` +
              `running unpinned this turn`,
          );
        }
        let env = resolved.env;
        // accessTokenFor returns undefined for the ACTIVE slug by design: the
        // CLI's own credential file already is that account, and refreshing it
        // here would race the server's mirror (see account-rotation.ts).
        const token = slug ? await accessTokenFor(slug) : undefined;
        if (token) {
          env = { ...env, CLAUDE_CODE_OAUTH_TOKEN: token };
          // An ambient ANTHROPIC_API_KEY silently outranks the OAuth token and
          // would bill a different credential than the one we just selected —
          // making rotation a no-op that looks like it worked.
          delete env.ANTHROPIC_API_KEY;
        }
        return { env, slug };
      };

      // Which usage window this turn needs headroom in. The claude CLI's
      // default model is Fable (Mark's default everywhere), so an unset model
      // needs the MODEL-SCOPED Fable window, not just the all-models pair —
      // Anthropic's per-model weekly caps (~Jul 2026) made those independent.
      const wantsFable = !opts.model || /fable/i.test(opts.model);
      const requiredWindow: RequiredWindow = wantsFable ? "fable" : "all";
      /** Model for the Fable-capped-everywhere same-turn fallback. */
      const OPUS_FALLBACK_MODEL = "claude-opus-5";

      let attempt = await buildAttempt(chooseSlug(pinnedSlug, requiredWindow));
      if (pinnedSlug && !listSlugs().includes(pinnedSlug)) {
        // The pin names an account that no longer exists in the registry —
        // genuinely dead, so forget it. A pin that is merely CAPPED is NOT
        // dead: the rotated run re-pins the same session to the new slug
        // (sessions are keyed by workdir, not by account).
        dropPin(resumeSessionId);
      }

      let result = await runAttempt(attempt.env);

      // ── Quota rotation ────────────────────────────────────────────────
      // Gate 1 (before the regex even runs): the reply must LOOK like nothing
      // but a cap notice. The patterns are deliberately loose — "limit
      // reached" appears in ordinary prose — so they are only ever applied to
      // a short reply with no observed tool activity. A real answer is never
      // re-run and never replaced.
      const isPureNotice = (r: RunResult): boolean =>
        r.text.trim().length < 300 && (!toolsObservable || toolCallsSeen === 0);
      // Retrying is a STRICTER bar than marking. A zero tool count only means
      // "no side effects" when tool events were observable in the first place;
      // with the progress rail off we can mark the account but must hand the
      // turn back rather than risk duplicating work the agent already did.
      const canRetryTurn = (): boolean => toolsObservable && toolCallsSeen === 0;

      const maxRotations = Math.max(1, Math.min(listSlugs().length, 10));
      const tried = new Set<string>();
      let markedThisTurn = false;
      for (let rot = 0; rot < maxRotations; rot++) {
        if (!attempt.slug || !isPureNotice(result)) break;
        const signal = detectQuotaExhaustion(result.text);
        if (!signal.exhausted) break;
        const capped = attempt.slug;

        // Gate 2: the AUTHORITATIVE answer is the structured /usage numbers,
        // never the prose. The regex only decided this was worth checking.
        // A MODEL-SCOPED (Fable) cap shows all-models headroom but a capped
        // Fable window — for a Fable turn that is still a real cap; the probe
        // has already written the fable hold. Probe unreachable → the AI Ops
        // usage cache (5-min fresh) is the secondary witness for the same fact.
        const probe = await probeAccount(capped);
        const fableCapHere =
          wantsFable && (probe.fresh ? probe.fableCapped : cacheSaysFableCapped(capped));
        if (probe.fresh && !probe.capped && !fableCapHere) break; // real headroom — stale notice
        if (probe.fresh) {
          markedThisTurn = true; // probeAccount wrote the hold(s) from server truth
        } else if (fableCapHere) {
          // Probe unreachable, but the watchdog's fresh numbers say the Fable
          // window is spent — structured evidence, not prose. Fable-only hold.
          markFableLimited(capped, null);
          markedThisTurn = true;
        } else if (signal.resetsAt) {
          // Probe unreachable. Mark ONLY on an explicit reset clause — that is
          // the one piece of evidence a false-positive regex match cannot
          // fabricate. Without it, leave the account alone and hand the reply
          // back untouched.
          markRateLimited(capped, signal.resetsAt);
          markedThisTurn = true;
        } else {
          log.warn(
            `account-rotation: ${capped} produced a limit-shaped reply but the probe was unreachable and ` +
              `no reset time was stated — not marking the account.`,
          );
          break;
        }
        tried.add(capped);

        // Retry-safety contract: re-run the turn only when nothing has been
        // delivered (guaranteed — provider.run returns before the caller sends
        // anything) AND no tool side effects exist to duplicate. The account is
        // already marked above, so the NEXT turn starts healthy either way.
        if (!canRetryTurn()) {
          log.warn(
            `account-rotation: ${capped} marked capped, but tool activity is unobservable this turn ` +
              `(progress rail off) — not re-running; the next turn rotates.`,
          );
          break;
        }
        const next = nextHealthySlug(tried, requiredWindow);
        if (!next) break;
        log.warn(`account-rotation: ${capped} capped — retrying this turn on ${next}`);
        attempt = await buildAttempt(next);
        result = await runAttempt(attempt.env);
      }

      // ── Fable-capped-everywhere fallbacks ─────────────────────────────
      // The Fable window is spent on every account but the all-models windows
      // may still have headroom: answer the SAME turn on Opus 5 rather than
      // hand back a dead-end notice. Gated exactly like a rotation retry
      // (markedThisTurn + pure notice + canRetryTurn), and only for turns that
      // wanted Fable in the first place.
      if (
        wantsFable &&
        markedThisTurn &&
        isPureNotice(result) &&
        detectQuotaExhaustion(result.text).exhausted &&
        !listSlugs().some((s) => isHealthy(s, "fable"))
      ) {
        let answered = false;
        if (canRetryTurn()) {
          const opusSlug = chooseSlug(attempt.slug ?? pinnedSlug, "all");
          if (opusSlug && isHealthy(opusSlug, "all")) {
            log.warn(
              `account-rotation: Fable window capped on every account — retrying this turn on ` +
                `${OPUS_FALLBACK_MODEL} via ${opusSlug}`,
            );
            const opusAttempt = await buildAttempt(opusSlug);
            const opusResult = await runAttempt(opusAttempt.env, OPUS_FALLBACK_MODEL);
            attempt = opusAttempt;
            if (!(isPureNotice(opusResult) && detectQuotaExhaustion(opusResult.text).exhausted)) {
              result = {
                ...opusResult,
                text: `⚠️ Fable capped everywhere — answered on Opus 5.\n\n${opusResult.text}`,
              };
              answered = true;
            } else {
              result = opusResult;
            }
          }
        } else {
          log.warn(
            `account-rotation: Fable window capped everywhere, but tool activity is unobservable ` +
              `this turn — not re-running on ${OPUS_FALLBACK_MODEL}; replying with options.`,
          );
        }
        // Even the Opus lane failed (or was unsafe/unavailable): actionable
        // options — never the provider's raw notice as a dead end.
        if (!answered) result = { ...result, text: capOptionsMessage(), isError: true };
      }

      // Every account is capped and we proved it this turn: say so honestly
      // instead of forwarding Anthropic's raw notice. Gated on markedThisTurn
      // so a stale hold file can never eat a genuine reply. No cross-provider
      // failover — the @codex channel is separate by design.
      if (
        markedThisTurn &&
        isPureNotice(result) &&
        detectQuotaExhaustion(result.text).exhausted &&
        !listSlugs().some((s) => isHealthy(s))
      ) {
        result = { ...result, text: allCappedMessage(), isError: true };
      }

      // Re-pin the session to whichever account actually served it (a rotated
      // turn moves the pin forward; the session itself is never dropped).
      if (result.sessionId && attempt.slug) recordSessionSlug(result.sessionId, attempt.slug);
      return result;
    },
  };
}

export function providerNames(): string[] {
  return Object.keys(SPECS);
}
