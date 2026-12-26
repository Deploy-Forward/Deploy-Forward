/**
 * Antigravity CLI (Google) capture.
 *
 * PROVENANCE / CONFIDENCE: the on-disk layout and the line shape below were derived from
 * ONE real store on one machine (2026-12-07). One store is a single data point: nothing
 * here is vendor-documented, and the committed eval (eval/antigravity-audit.mjs) is the
 * tool that reconciles this parser against a real corpus. Until that reconciliation is
 * recorded the adapter is fingerprint-gated and eval-scripted, the same pre-publish
 * posture as pi, OpenClaw and Gemini CLI.
 *
 * On-disk layout (derived):
 *   <home>/brain/<uuid>/.system_generated/logs/transcript_full.jsonl   preferred
 *   <home>/brain/<uuid>/.system_generated/logs/transcript.jsonl        fallback
 *   <home>/brain/<uuid>/.system_generated/logs/chunks/...              NEVER read
 * One brain folder is one conversation and its folder name is the session id. The three
 * locations hold copies of the same steps, so exactly ONE file per folder is read: the
 * full transcript when it exists, otherwise the plain one. Reading two of them, or a
 * chunk, would count the same conversation more than once.
 *
 * Line shape: one JSON object per line. The ONLY fields this module reads are
 *   type, step_index, created_at, model, input_tokens, cache_read_tokens, output_tokens.
 * Every other field (the conversation text, reasoning text, tool calls, paths) is never
 * touched, and that allowlist is pinned by a test that plants sentinel text in a line and
 * asserts none of it reaches the summary or the wire payload.
 *
 * Token semantics (pinned by tests):
 *   - input_tokens is ALREADY EXCLUSIVE of cache reads, so it maps to `input` with no
 *     subtraction. This is the opposite of the Gemini CLI adapter, whose `cached` count is
 *     a subset of the prompt. Subtracting here would under-count fresh input.
 *   - cache_read_tokens maps to `cacheRead`; absent means zero.
 *   - output_tokens maps to `output`.
 *   - The log carries no cache-write counter and no reasoning counter, so cacheCreation
 *     and thinkingTokens are 0. Absence stays absent; nothing is estimated.
 *
 * Capture rails (the same as every sibling adapter):
 *   - REAL counters only. A PLANNER_RESPONSE line without numeric input_tokens AND
 *     output_tokens yields no usage and is counted as drift. A renamed token field is the
 *     silent-zero failure the counter exists to surface.
 *   - One usage atom per step_index. A step written twice keeps the LAST copy, so a
 *     rewritten step replaces its earlier counters instead of adding to them.
 *   - A torn final line (a conversation still being written) is tolerated and ignored.
 *   - The model is the line's own `model`, verbatim; absent is "unknown". The tool's
 *     settings file is never read for it.
 *   - The log carries no working directory, so repoHash is null and cwd is absent.
 *
 * Pricing is not decided here. The model id goes out verbatim and the pricing table
 * either has an exact row for it or the session is reported unpriced.
 *
 * The fingerprint gate (isOfficialAntigravityCli) is exported separately and is the
 * CALLER's responsibility, mirroring grok.ts, pi.ts and gemini.ts: scanAntigravityCorpus
 * never gates itself.
 */
import { join } from "node:path";
import { readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import { creditModel, foldModelBuckets, addTokens, ZERO } from "./jsonl.js";
import { sessionMue, lastNonzeroOccupancy } from "./contextEfficiency.js";
import { computeActivity, computeLoops, sliceActivityByDay, utcDayKey, type ActivityDaySlice } from "./activity.js";
import { geminiHome } from "./gemini.js";
import type { TrackerState } from "./config.js";
import type { SessionSummary, SessionDaySlice, TokenCounts } from "./types.js";

/**
 * Home resolution: DF_ANTIGRAVITY_HOME wins (the hermeticity override every adapter
 * has); otherwise the store lives in `antigravity-cli` under the Gemini home, so a test
 * that pins DF_GEMINI_HOME stays off the real store as well.
 */
export function antigravityHome(): string {
  return process.env.DF_ANTIGRAVITY_HOME ?? join(geminiHome(), "antigravity-cli");
}

/** The conversations root: <home>/brain. Each child folder is one conversation. */
export function antigravityBrainRoot(home: string = antigravityHome()): string {
  return join(home, "brain");
}

/** A conversation folder is named by a uuid. The name goes on the wire as the session
 *  id, so a folder of any other name is skipped rather than uploaded as an id. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Preferred first. The first one that exists is the only file read for its folder. */
const TRANSCRIPT_NAMES = ["transcript_full.jsonl", "transcript.jsonl"] as const;

/** The one transcript file chosen for a conversation folder. */
export interface AntigravitySessionFile {
  path: string;
  /** The brain folder name: the conversation's session id. */
  uuid: string;
}

/**
 * Exactly one transcript per brain folder: transcript_full.jsonl when present, else
 * transcript.jsonl. A folder with neither contributes nothing, and logs/chunks/ is never
 * listed or opened. Sorted by folder name so discovery order is stable across platforms.
 * An absent or unreadable home yields an empty list and never throws.
 */
export function antigravitySessionFiles(home: string = antigravityHome()): AntigravitySessionFile[] {
  const out: AntigravitySessionFile[] = [];
  let folders: Dirent[];
  try {
    folders = readdirSync(antigravityBrainRoot(home), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of folders) {
    if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
    const logs = join(antigravityBrainRoot(home), d.name, ".system_generated", "logs");
    for (const name of TRANSCRIPT_NAMES) {
      const path = join(logs, name);
      let isFile = false;
      try {
        isFile = statSync(path).isFile();
      } catch {
        isFile = false; // absent: try the fallback name
      }
      if (isFile) {
        out.push({ path, uuid: d.name });
        break;
      }
    }
  }
  return out.sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
}

/** The allowlisted fields of one line. Nothing else on the line is ever read. */
interface AllowedLine {
  type: unknown;
  step_index: unknown;
  created_at: unknown;
  model: unknown;
  input_tokens: unknown;
  cache_read_tokens: unknown;
  output_tokens: unknown;
}

/** Parse one line and copy out ONLY the allowlisted fields. Returns null when the line is
 *  not a JSON object. The parsed object itself never leaves this function. */
function readAllowedFields(line: string): AllowedLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  return {
    type: o.type,
    step_index: o.step_index,
    created_at: o.created_at,
    model: o.model,
    input_tokens: o.input_tokens,
    cache_read_tokens: o.cache_read_tokens,
    output_tokens: o.output_tokens,
  };
}

function isTranscriptLineShape(l: AllowedLine): boolean {
  return typeof l.step_index === "number" && typeof l.type === "string" && typeof l.created_at === "string";
}

/**
 * Is `home` an Antigravity CLI store? Structural fingerprint: at least one chosen
 * transcript whose first parseable line has a numeric step_index and string type and
 * created_at. A transcript-named file of another shape is refused, and a folder holding
 * only logs/chunks/ cannot vouch for the store because chunks are never read. An empty or
 * absent home returns false and never throws.
 */
export function isOfficialAntigravityCli(home: string = antigravityHome()): boolean {
  for (const f of antigravitySessionFiles(home)) {
    let content: string;
    try {
      content = readFileSync(f.path, "utf8");
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      const first = readAllowedFields(line);
      if (!first) continue; // not parseable: keep looking for the first line that is
      if (isTranscriptLineShape(first)) return true;
      break; // the first parseable line is another shape: this file does not vouch
    }
  }
  return false;
}

/** One real, token-accounted planner response. `ts` is Unix ms from the line's created_at. */
interface ResolvedUsage {
  ts: number;
  model: string;
  tokens: TokenCounts;
}

/** Everything extracted from one transcript's content. Counts, timestamps and model ids
 *  only: no field of this object can hold conversation text. */
export interface AntigravityFileAtoms {
  /** Real usage atoms, one per step_index (last copy wins), sorted by ts ascending. */
  usage: ResolvedUsage[];
  /** Every dated line's created_at: the activity stream. */
  timestamps: number[];
  /** USER_INPUT lines: human turns. */
  humanPromptTimestamps: number[];
  /** Distinct planner steps observed, whether or not they carried usable counters. */
  messageCount: number;
  /** Always 0: the log carries no reasoning counter and none is invented. */
  thinkingTokens: number;
  /** Planner responses that could not be credited (missing counters, step index or
   *  timestamp) plus unparseable lines other than a torn final line: the drift numerator. */
  unknownLines: number;
  /** Every planner response plus every unparseable line: the drift denominator. User and
   *  plumbing lines are excluded so a healthy store does not read as mostly drift. */
  totalLines: number;
}

/**
 * Parse one transcript's content, line by line. Pure: no filesystem, no network. A
 * corrupt line never sinks the rest of the file.
 */
export function parseAntigravityTranscript(content: string): AntigravityFileAtoms {
  const out: AntigravityFileAtoms = {
    usage: [],
    timestamps: [],
    humanPromptTimestamps: [],
    messageCount: 0,
    thinkingTokens: 0,
    unknownLines: 0,
    totalLines: 0,
  };
  // Keyed by step_index so a rewritten step replaces its earlier copy.
  const usageByStep = new Map<number, ResolvedUsage>();
  const humanByStep = new Map<number, number>();
  const plannerSteps = new Set<number>();
  /** Model of the latest planner response that named one: the model a checkpoint is credited to. */
  let servingModel = "unknown";

  const lines = content.split("\n");
  // An append-only log ends every complete line with a newline, so a last piece with no
  // newline after it is a write in progress.
  const tornTail = content.endsWith("\n") ? -1 : lines.length - 1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const line = readAllowedFields(trimmed);
    if (!line) {
      if (i === tornTail) continue; // the torn final line: tolerated, not drift
      out.totalLines++;
      out.unknownLines++;
      continue;
    }

    const ts = typeof line.created_at === "string" ? Date.parse(line.created_at) : NaN;
    if (Number.isFinite(ts)) out.timestamps.push(ts);
    const step = typeof line.step_index === "number" && Number.isFinite(line.step_index) ? line.step_index : null;

    if (line.type === "USER_INPUT") {
      if (Number.isFinite(ts)) {
        if (step === null) out.humanPromptTimestamps.push(ts);
        else humanByStep.set(step, ts);
      }
      continue;
    }
    const input = line.input_tokens;
    const output = line.output_tokens;
    // A context compaction is a model call too: its CHECKPOINT line carries that call's own
    // counters. A checkpoint without them (older CLI builds) stays plumbing, not drift.
    const checkpoint = line.type === "CHECKPOINT" && typeof input === "number" && typeof output === "number";
    if (line.type !== "PLANNER_RESPONSE" && !checkpoint) continue; // plumbing: dated above, no counters

    out.totalLines++;
    if (!checkpoint) {
      if (step !== null) plannerSteps.add(step);
      if (typeof line.model === "string" && line.model) servingModel = line.model;
    }
    if (
      step === null ||
      !Number.isFinite(ts) ||
      typeof input !== "number" ||
      typeof output !== "number" ||
      !Number.isFinite(input) ||
      !Number.isFinite(output)
    ) {
      out.unknownLines++; // real counters only: never estimated
      continue;
    }
    const cacheRead =
      typeof line.cache_read_tokens === "number" && Number.isFinite(line.cache_read_tokens) ? line.cache_read_tokens : 0;
    usageByStep.set(step, {
      ts,
      // The line's own model, verbatim. A model is deliberately NOT derived from the step-0 marker.
      // A checkpoint names none, so it takes the model of the planner response before it.
      model: typeof line.model === "string" && line.model ? line.model : checkpoint ? servingModel : "unknown",
      tokens: {
        input: Math.max(0, input), // already exclusive of cache reads: no subtraction
        output: Math.max(0, output),
        cacheRead: Math.max(0, cacheRead),
        cacheCreation: 0, // the log carries no cache-write counter
      },
    });
  }

  out.messageCount = plannerSteps.size;
  out.usage = [...usageByStep.entries()]
    .sort((a, b) => a[1].ts - b[1].ts || a[0] - b[0])
    .map(([, u]) => u);
  out.humanPromptTimestamps.push(...humanByStep.values());
  out.timestamps.sort((a, b) => a - b);
  out.humanPromptTimestamps.sort((a, b) => a - b);
  return out;
}

/**
 * Wire day slices: activity quanta clipped at UTC midnights, and each usage atom bucketed
 * by the UTC day of its own timestamp. A local copy of the walk pi.ts uses, for the same
 * reason pi.ts keeps its own. Returns undefined for a single-day conversation so its
 * record stays free of a redundant one-element array.
 */
function buildDaySlices(
  activityDays: Map<string, ActivityDaySlice>,
  usage: ResolvedUsage[],
): SessionDaySlice[] | undefined {
  const tokensByDay = new Map<string, Map<string, TokenCounts>>();
  for (const u of usage) {
    const day = utcDayKey(u.ts);
    let dayModels = tokensByDay.get(day);
    if (!dayModels) {
      dayModels = new Map();
      tokensByDay.set(day, dayModels);
    }
    creditModel(dayModels, u.model, u.tokens);
  }

  const dayKeys = new Set<string>([...activityDays.keys(), ...tokensByDay.keys()]);
  if (dayKeys.size < 2) return undefined;

  return [...dayKeys].sort().map((day) => {
    const a = activityDays.get(day) ?? { activeMs: 0, idleMs: 0 };
    const dayModels = tokensByDay.get(day) ? foldModelBuckets(tokensByDay.get(day)!) : [];
    const tokens: TokenCounts = { ...ZERO };
    for (const m of dayModels) addTokens(tokens, m);
    return {
      day,
      activeMs: a.activeMs,
      idleMs: a.idleMs,
      tokens,
      ...(dayModels.length ? { models: dayModels } : {}),
    };
  });
}

/** scanAntigravityCorpus's full result: sessions plus the drift counters and the
 *  read-failure list, the same shape sync threads for pi and Gemini CLI. */
export interface AntigravityCorpusScan {
  sessions: SessionSummary[];
  unknownLines: number;
  totalLines: number;
  /** Files that were listed but could not be read. The caller must not advance a size
   *  cursor for these, or the conversation would be marked synced without being parsed. */
  readFailures: string[];
}

/**
 * Summarize the whole store: one SessionSummary per brain folder that has at least one
 * real, token-accounted planner response. Deterministic: an unchanged store re-scans to
 * an identical record, so sync's digest gate uploads nothing for it. Does NOT check
 * isOfficialAntigravityCli itself; that gate belongs to the caller.
 */
export function scanAntigravityCorpus(state: TrackerState, home: string = antigravityHome()): AntigravityCorpusScan {
  const sessions: SessionSummary[] = [];
  let unknownLines = 0;
  let totalLines = 0;
  const readFailures: string[] = [];

  for (const file of antigravitySessionFiles(home)) {
    let content: string;
    try {
      content = readFileSync(file.path, "utf8");
    } catch {
      readFailures.push(file.path); // one unreadable file never aborts the scan
      continue;
    }
    const atoms = parseAntigravityTranscript(content);
    unknownLines += atoms.unknownLines;
    totalLines += atoms.totalLines;
    if (atoms.usage.length === 0) continue; // no real counters: nothing to report

    const byModel = new Map<string, TokenCounts>();
    for (const u of atoms.usage) creditModel(byModel, u.model, u.tokens);
    const models = foldModelBuckets(byModel);
    const tokens: TokenCounts = { ...ZERO };
    for (const m of models) addTokens(tokens, m);

    // Every usage atom has a parseable created_at, so the pool is never empty here.
    const tsPool = atoms.timestamps;
    const activity = computeActivity(tsPool, state.gapMs);
    const loops = computeLoops(tsPool, atoms.humanPromptTimestamps, state.gapMs);
    const startedAt = tsPool[0] ?? 0; // deterministic, never Date.now()
    const days = buildDaySlices(sliceActivityByDay(tsPool, state.gapMs), atoms.usage);

    sessions.push({
      tool: "antigravity",
      toolSessionId: file.uuid,
      model: atoms.usage[atoms.usage.length - 1]?.model ?? models[0]?.id ?? "unknown",
      tokens,
      models,
      entryPoint: "cli",
      thinkingTokens: atoms.thinkingTokens,
      // Per-step usage is recorded, so the same vendor-neutral context seams the sibling
      // per-turn adapters use apply. Status only; context occupancy is local-only.
      mue: sessionMue(atoms.usage),
      context: lastNonzeroOccupancy(atoms.usage),
      days,
      skills: undefined,
      agents: undefined,
      wallMs: activity.wallMs,
      activeMs: activity.activeMs,
      idleMs: activity.idleMs,
      startedAt,
      endedAt: startedAt + activity.wallMs,
      repoHash: null, // the log carries no working directory
      messageCount: atoms.messageCount,
      turns: loops.turns,
      longestLoopMs: loops.longestLoopMs,
    });
  }
  return { sessions, unknownLines, totalLines, readFailures };
}

/** Thin wrapper for call sites that only need the sessions. */
export function summarizeAntigravityCorpus(state: TrackerState, home: string = antigravityHome()): SessionSummary[] {
  return scanAntigravityCorpus(state, home).sessions;
}
