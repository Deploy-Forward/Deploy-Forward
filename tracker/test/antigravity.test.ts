/**
 * Antigravity CLI capture tests.
 *
 * Every assertion below is the specification tracker/src/antigravity.ts must satisfy.
 *
 * PROVENANCE: only the on-disk FILE LAYOUT was taken from a real store (file names and
 * counts, nothing else). Every line in every fixture here is invented: no real prompt,
 * reasoning text, tool argument, path or conversation id is copied in.
 *
 * On-disk layout:
 *   <home>/brain/<uuid>/.system_generated/logs/transcript_full.jsonl   preferred
 *   <home>/brain/<uuid>/.system_generated/logs/transcript.jsonl        fallback
 *   <home>/brain/<uuid>/.system_generated/logs/chunks/...              never read
 * One brain folder is one conversation; its folder name is the session id.
 *
 * Line shape (the ONLY fields the adapter may read): type, step_index, created_at,
 * model, input_tokens, cache_read_tokens, output_tokens.
 *
 * Token semantics pinned here: input_tokens is already EXCLUSIVE of cache reads, so it
 * maps to input with no subtraction (the opposite of the Gemini CLI adapter, whose
 * `cached` is a subset of the prompt).
 *
 * HERMETICITY: every corpus-level test passes an explicit mkdtemp home or pins
 * DF_ANTIGRAVITY_HOME. The real store is never read here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseAntigravityTranscript,
  isOfficialAntigravityCli,
  antigravityHome,
  antigravitySessionFiles,
  scanAntigravityCorpus,
} from "../src/antigravity.ts";
import { toIngest } from "../src/sync.ts";
import type { TrackerState } from "../src/config.ts";

const STATE = { repoHmacKey: "test-key", gapMs: 5 * 60_000 } as unknown as TrackerState;

// Invented conversation ids in the folder-name shape.
const UUID_A = "0a1b2c3d-1111-4222-8333-444455556666";
const UUID_B = "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";

// ---------------------------------------------------------------------------
// Fixture builders: invented content only
// ---------------------------------------------------------------------------

function userLine(o: { step: number; ts: string; content?: string }): string {
  return JSON.stringify({
    step_index: o.step,
    type: "USER_INPUT",
    created_at: o.ts,
    content: o.content ?? "invented user prompt",
  });
}

function plannerLine(o: {
  step: number;
  ts: string;
  model?: string;
  input?: number;
  cacheRead?: number;
  output?: number;
  omitTokens?: boolean;
  extra?: Record<string, unknown>;
}): string {
  const line: Record<string, unknown> = {
    step_index: o.step,
    type: "PLANNER_RESPONSE",
    created_at: o.ts,
  };
  if (o.model !== undefined) line.model = o.model;
  if (!o.omitTokens) {
    line.input_tokens = o.input ?? 0;
    if (o.cacheRead !== undefined) line.cache_read_tokens = o.cacheRead;
    line.output_tokens = o.output ?? 0;
  }
  return JSON.stringify({ ...line, ...(o.extra ?? {}) });
}

function checkpointLine(o: { step: number; ts: string; input?: number; cacheRead?: number; output?: number }): string {
  return JSON.stringify({
    step_index: o.step,
    type: "CHECKPOINT",
    created_at: o.ts,
    input_tokens: o.input,
    cache_read_tokens: o.cacheRead,
    output_tokens: o.output,
  });
}

function otherLine(o: { step: number; ts: string }): string {
  return JSON.stringify({ step_index: o.step, type: "INVENTED_PLUMBING_STEP", created_at: o.ts });
}

function logsDir(home: string, uuid: string): string {
  return join(home, "brain", uuid, ".system_generated", "logs");
}

/** Write one brain folder. Each present key becomes a file; lines end with a newline,
 *  the way an append-only log is written. */
function writeBrain(
  home: string,
  uuid: string,
  files: { full?: string[]; plain?: string[]; chunkFull?: string[]; chunkPlain?: string[] },
): { full: string; plain: string } {
  const logs = logsDir(home, uuid);
  mkdirSync(logs, { recursive: true });
  const body = (lines: string[]) => lines.map((l) => l + "\n").join("");
  const full = join(logs, "transcript_full.jsonl");
  const plain = join(logs, "transcript.jsonl");
  if (files.full) writeFileSync(full, body(files.full));
  if (files.plain) writeFileSync(plain, body(files.plain));
  if (files.chunkFull) {
    mkdirSync(join(logs, "chunks", "transcript_full"), { recursive: true });
    writeFileSync(join(logs, "chunks", "transcript_full", "0.jsonl"), body(files.chunkFull));
  }
  if (files.chunkPlain) {
    mkdirSync(join(logs, "chunks", "transcript"), { recursive: true });
    writeFileSync(join(logs, "chunks", "transcript", "0.jsonl"), body(files.chunkPlain));
  }
  return { full, plain };
}

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), "df-agy-"));
}

// ===========================================================================
// parseAntigravityTranscript: pure, no filesystem
// ===========================================================================

test("parse: input_tokens is already exclusive of cache reads, so 3419 / 9165 maps with no subtraction", () => {
  const atoms = parseAntigravityTranscript(
    [
      userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" }),
      plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 3419, cacheRead: 9165, output: 412 }),
    ].join("\n") + "\n",
  );
  assert.equal(atoms.usage.length, 1);
  assert.deepEqual(
    atoms.usage[0].tokens,
    { input: 3419, output: 412, cacheRead: 9165, cacheCreation: 0 },
    "input stays 3419 (never 3419 - 9165 clamped to 0); cache reads sit beside it, not inside it",
  );
  assert.equal(atoms.thinkingTokens, 0, "the log carries no reasoning counter, so none is invented");
  assert.equal(atoms.unknownLines, 0);
  assert.equal(atoms.humanPromptTimestamps.length, 1, "the USER_INPUT line is the human turn");
});

test("parse: an absent cache_read_tokens is zero cache reads, and input is unchanged", () => {
  const atoms = parseAntigravityTranscript(
    plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 700, output: 30 }) + "\n",
  );
  assert.deepEqual(atoms.usage[0].tokens, { input: 700, output: 30, cacheRead: 0, cacheCreation: 0 });
});

test("parse: a PLANNER_RESPONSE without token fields counts as drift and yields no usage", () => {
  const atoms = parseAntigravityTranscript(
    [
      userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" }),
      otherLine({ step: 1, ts: "2026-03-10T10:00:05.000Z" }),
      plannerLine({ step: 2, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", omitTokens: true }),
    ].join("\n") + "\n",
  );
  assert.equal(atoms.usage.length, 0, "no numeric counters means no usage atom, never an estimate");
  assert.equal(atoms.unknownLines, 1, "only the token-less planner response is drift; user and plumbing lines are not");
  assert.ok(atoms.totalLines >= 1, "the planner response counts toward the drift denominator");
  assert.equal(atoms.timestamps.length, 3, "every dated line still feeds the activity pool");
});

test("parse: the model is kept verbatim, and an absent model is \"unknown\"", () => {
  const atoms = parseAntigravityTranscript(
    [
      plannerLine({ step: 1, ts: "2026-03-10T10:00:10.000Z", model: "Agy-Model.B-preview@2026", input: 10, output: 1 }),
      plannerLine({ step: 2, ts: "2026-03-10T10:00:20.000Z", input: 20, output: 2 }),
    ].join("\n") + "\n",
  );
  assert.equal(atoms.usage.length, 2);
  assert.equal(atoms.usage[0].model, "Agy-Model.B-preview@2026", "no lowercasing, trimming or suffix stripping");
  assert.equal(atoms.usage[1].model, "unknown", "a missing model is labeled, never guessed");
});

test("parse: a repeated step_index yields one atom, and the last line wins", () => {
  const atoms = parseAntigravityTranscript(
    [
      plannerLine({ step: 1, ts: "2026-03-10T10:00:10.000Z", model: "agy-model-a", input: 100, cacheRead: 1000, output: 10 }),
      plannerLine({ step: 2, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 5, cacheRead: 50, output: 1 }),
      // The same step written again with larger counters (a rewritten step).
      plannerLine({ step: 1, ts: "2026-03-10T10:00:30.000Z", model: "agy-model-a", input: 140, cacheRead: 1400, output: 14 }),
    ].join("\n") + "\n",
  );
  assert.equal(atoms.usage.length, 2, "two distinct step indexes, two atoms");
  const sum = atoms.usage.reduce(
    (a, u) => ({ input: a.input + u.tokens.input, output: a.output + u.tokens.output, cacheRead: a.cacheRead + u.tokens.cacheRead }),
    { input: 0, output: 0, cacheRead: 0 },
  );
  assert.deepEqual(sum, { input: 145, output: 15, cacheRead: 1450 }, "140+5 / 14+1 / 1400+50: the first copy of step 1 is replaced, not added");
});

test("parse: a CHECKPOINT that carries counters is a model call, credited to the model serving the conversation", () => {
  const at = parseAntigravityTranscript([
    plannerLine({ step: 1, ts: "2026-03-01T10:00:00.000Z", model: "gemini-test-a", input: 100, cacheRead: 20, output: 5 }),
    checkpointLine({ step: 2, ts: "2026-03-01T10:01:00.000Z", input: 40, cacheRead: 300, output: 60 }),
    plannerLine({ step: 3, ts: "2026-03-01T10:02:00.000Z", model: "gemini-test-b", input: 7, output: 3 }),
  ].join("\n") + "\n");
  assert.deepEqual(at.usage.map((u) => [u.model, u.tokens.input, u.tokens.cacheRead, u.tokens.output]), [
    ["gemini-test-a", 100, 20, 5],
    ["gemini-test-a", 40, 300, 60],
    ["gemini-test-b", 7, 0, 3],
  ]);
  assert.equal(at.messageCount, 2, "a checkpoint is not a reply");
  assert.equal(at.unknownLines, 0);
});

test("parse: a CHECKPOINT before any planner response is credited to \"unknown\", never to a later model", () => {
  const at = parseAntigravityTranscript([
    checkpointLine({ step: 1, ts: "2026-03-01T10:00:00.000Z", input: 40, cacheRead: 0, output: 6 }),
    plannerLine({ step: 2, ts: "2026-03-01T10:01:00.000Z", model: "gemini-test-a", input: 7, output: 3 }),
  ].join("\n") + "\n");
  assert.deepEqual(at.usage.map((u) => u.model), ["unknown", "gemini-test-a"]);
});

test("parse: a CHECKPOINT without counters is plumbing, not drift, and a rewritten one counts once", () => {
  const at = parseAntigravityTranscript([
    plannerLine({ step: 1, ts: "2026-03-01T10:00:00.000Z", model: "gemini-test-a", input: 10, output: 5 }),
    checkpointLine({ step: 2, ts: "2026-03-01T10:01:00.000Z" }),
    checkpointLine({ step: 3, ts: "2026-03-01T10:02:00.000Z", input: 1, cacheRead: 1, output: 1 }),
    checkpointLine({ step: 3, ts: "2026-03-01T10:02:00.000Z", input: 40, cacheRead: 300, output: 60 }),
  ].join("\n") + "\n");
  assert.deepEqual(at.usage.map((u) => u.tokens.output), [5, 60]);
  assert.equal(at.unknownLines, 0);
});

test("parse: a torn final line is tolerated and the complete lines before it still count", () => {
  const whole = plannerLine({ step: 1, ts: "2026-03-10T10:00:10.000Z", model: "agy-model-a", input: 100, cacheRead: 1000, output: 10 });
  const torn = plannerLine({ step: 2, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 999, cacheRead: 9999, output: 99 }).slice(0, 41);
  let atoms: ReturnType<typeof parseAntigravityTranscript> | undefined;
  assert.doesNotThrow(() => {
    atoms = parseAntigravityTranscript(whole + "\n" + torn);
  });
  assert.equal(atoms!.usage.length, 1);
  assert.deepEqual(atoms!.usage[0].tokens, { input: 100, output: 10, cacheRead: 1000, cacheCreation: 0 });
});

// ===========================================================================
// scanAntigravityCorpus: hermetic, fixture home only
// ===========================================================================

test("scan: the session id is the brain folder uuid and the tool is \"antigravity\"", () => {
  const home = freshHome();
  try {
    writeBrain(home, UUID_A, {
      full: [
        userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" }),
        plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 3419, cacheRead: 9165, output: 412 }),
        plannerLine({ step: 2, ts: "2026-03-10T10:01:00.000Z", model: "agy-model-a", input: 81, cacheRead: 835, output: 88 }),
      ],
    });
    const scan = scanAntigravityCorpus(STATE, home);
    assert.equal(scan.sessions.length, 1, "one summary per brain folder");
    const s = scan.sessions[0];
    assert.equal(s.tool, "antigravity");
    assert.equal(s.toolSessionId, UUID_A);
    assert.deepEqual(s.tokens, { input: 3500, output: 500, cacheRead: 10000, cacheCreation: 0 });
    assert.deepEqual(s.models, [{ id: "agy-model-a", input: 3500, output: 500, cacheRead: 10000, cacheCreation: 0 }]);
    assert.equal(s.model, "agy-model-a");
    assert.equal(s.thinkingTokens, 0);
    assert.equal(s.entryPoint, "cli");
    assert.equal(s.repoHash, null, "the log carries no working directory, so no repo pseudonym is derived");
    assert.equal(s.cwd, undefined);
    assert.equal(s.startedAt, Date.parse("2026-03-10T10:00:00.000Z"), "startedAt is the first timestamp in the file");
    // 60s between the first and last line, plus the 30s tail the shared activity rule
    // credits to a final event (activity.ts computeActivity), as for every other harness.
    assert.equal(s.wallMs, 90_000);
    assert.equal(s.endedAt, s.startedAt + s.wallMs);
    assert.equal(s.days, undefined, "a single-day conversation carries no day slices");
    assert.deepEqual(scanAntigravityCorpus(STATE, home), scan, "an unchanged store re-scans to an identical record");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("scan: a conversation spanning three UTC days yields day slices that sum exactly to the session totals", () => {
  const home = freshHome();
  try {
    writeBrain(home, UUID_A, {
      full: [
        userLine({ step: 0, ts: "2026-03-10T22:00:00.000Z" }),
        plannerLine({ step: 1, ts: "2026-03-10T22:01:00.000Z", model: "agy-model-a", input: 100, cacheRead: 1000, output: 10 }),
        userLine({ step: 2, ts: "2026-03-11T09:00:00.000Z" }),
        plannerLine({ step: 3, ts: "2026-03-11T09:02:00.000Z", model: "agy-model-a", input: 200, cacheRead: 2000, output: 20 }),
        plannerLine({ step: 4, ts: "2026-03-11T09:03:00.000Z", model: "agy-model-b", input: 5, cacheRead: 50, output: 1 }),
        userLine({ step: 5, ts: "2026-03-12T15:00:00.000Z" }),
        plannerLine({ step: 6, ts: "2026-03-12T15:01:00.000Z", model: "agy-model-a", input: 300, cacheRead: 3000, output: 30 }),
      ],
    });
    const [s] = scanAntigravityCorpus(STATE, home).sessions;
    assert.deepEqual(s.tokens, { input: 605, output: 61, cacheRead: 6050, cacheCreation: 0 });
    assert.ok(s.days, "a multi-day conversation carries day slices");
    const days = s.days!;
    assert.deepEqual(days.map((d) => d.day), ["2026-03-10", "2026-03-11", "2026-03-12"]);
    // Literal slices: each planner response lands on the UTC day of its own created_at.
    assert.deepEqual(days[0].tokens, { input: 100, output: 10, cacheRead: 1000, cacheCreation: 0 });
    assert.deepEqual(days[1].tokens, { input: 205, output: 21, cacheRead: 2050, cacheCreation: 0 });
    assert.deepEqual(days[2].tokens, { input: 300, output: 30, cacheRead: 3000, cacheCreation: 0 });
    assert.deepEqual(
      [...(days[1].models ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: "agy-model-a", input: 200, output: 20, cacheRead: 2000, cacheCreation: 0 },
        { id: "agy-model-b", input: 5, output: 1, cacheRead: 50, cacheCreation: 0 },
      ],
    );
    // 100+205+300 / 10+21+30 / 1000+2050+3000 are the session totals asserted above.
    let active = 0;
    let idle = 0;
    for (const d of days) {
      active += d.activeMs;
      idle += d.idleMs;
    }
    assert.equal(active, s.activeMs, "day-slice active time conserves exactly");
    assert.equal(idle, s.idleMs, "day-slice idle time conserves exactly");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("scan: with transcript_full.jsonl, transcript.jsonl and a logs/chunks copy present, only the full file is counted", () => {
  const home = freshHome();
  try {
    const whole = [
      userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" }),
      plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 100, cacheRead: 1000, output: 10 }),
      plannerLine({ step: 2, ts: "2026-03-10T10:00:40.000Z", model: "agy-model-a", input: 200, cacheRead: 2000, output: 20 }),
    ];
    const paths = writeBrain(home, UUID_A, {
      full: whole,
      // The shorter sibling log: a subset of the same steps.
      plain: whole.slice(0, 2),
      // Chunk copies carry counters that appear nowhere else, so any read of them shows.
      chunkFull: [plannerLine({ step: 7, ts: "2026-03-10T10:05:00.000Z", model: "agy-model-a", input: 70_000, cacheRead: 700_000, output: 7_000 })],
      chunkPlain: [plannerLine({ step: 8, ts: "2026-03-10T10:06:00.000Z", model: "agy-model-a", input: 80_000, cacheRead: 800_000, output: 8_000 })],
    });
    const files = antigravitySessionFiles(home);
    assert.deepEqual(files.map((f) => f.path), [paths.full], "exactly one file per brain folder, and it is the full transcript");
    const scan = scanAntigravityCorpus(STATE, home);
    assert.equal(scan.sessions.length, 1, "three copies of one conversation are still one session");
    assert.deepEqual(
      scan.sessions[0].tokens,
      { input: 300, output: 30, cacheRead: 3000, cacheCreation: 0 },
      "the full file once: not full + plain (400 input), and never a chunk (70,000 or 80,000 input)",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("scan: falls back to transcript.jsonl when the full file is absent, and still never reads chunks", () => {
  const home = freshHome();
  try {
    const paths = writeBrain(home, UUID_B, {
      plain: [
        userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" }),
        plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 40, cacheRead: 400, output: 4 }),
      ],
      chunkPlain: [plannerLine({ step: 8, ts: "2026-03-10T10:06:00.000Z", model: "agy-model-a", input: 80_000, cacheRead: 800_000, output: 8_000 })],
    });
    assert.deepEqual(antigravitySessionFiles(home).map((f) => f.path), [paths.plain]);
    const scan = scanAntigravityCorpus(STATE, home);
    assert.equal(scan.sessions.length, 1);
    assert.equal(scan.sessions[0].toolSessionId, UUID_B);
    assert.deepEqual(scan.sessions[0].tokens, { input: 40, output: 4, cacheRead: 400, cacheCreation: 0 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("scan: an empty or absent home yields no sessions and never throws", () => {
  const home = freshHome();
  try {
    assert.deepEqual(scanAntigravityCorpus(STATE, home).sessions, []);
    assert.deepEqual(scanAntigravityCorpus(STATE, join(home, "does-not-exist")).sessions, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ===========================================================================
// Field allowlist: counts and labels only, never conversation text
// ===========================================================================

test("allowlist: a line stuffed with content, thinking and tool_calls leaks none of that text into the summary or the wire payload", () => {
  const SECRETS = [
    "SENTINEL-CONTENT-7f3a",
    "SENTINEL-THINKING-2b9c",
    "SENTINEL-TOOLARG-e41d",
    "SENTINEL-TOOLNAME-55aa",
    "SENTINEL-PROMPT-c0de",
    "SENTINEL-PATH-91ff",
    "SENTINEL-EXTRA-0b0b",
  ];
  const home = freshHome();
  try {
    const lines = [
      userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z", content: "SENTINEL-PROMPT-c0de" }),
      plannerLine({
        step: 1,
        ts: "2026-03-10T10:00:20.000Z",
        model: "agy-model-a",
        input: 100,
        cacheRead: 1000,
        output: 10,
        extra: {
          content: "SENTINEL-CONTENT-7f3a",
          thinking: "SENTINEL-THINKING-2b9c",
          tool_calls: [{ name: "SENTINEL-TOOLNAME-55aa", args: { path: "/SENTINEL-PATH-91ff", text: "SENTINEL-TOOLARG-e41d" } }],
          cwd: "/SENTINEL-PATH-91ff",
          some_future_field: { note: "SENTINEL-EXTRA-0b0b" },
        },
      }),
    ];
    writeBrain(home, UUID_A, { full: lines });

    const atoms = JSON.stringify(parseAntigravityTranscript(lines.join("\n") + "\n"));
    const scan = scanAntigravityCorpus(STATE, home);
    assert.equal(scan.sessions.length, 1);
    const summary = JSON.stringify(scan);
    const wire = JSON.stringify(toIngest(scan.sessions[0]));
    for (const secret of SECRETS) {
      assert.equal(atoms.includes(secret), false, `parsed atoms must not carry ${secret}`);
      assert.equal(summary.includes(secret), false, `scan result must not carry ${secret}`);
      assert.equal(wire.includes(secret), false, `wire payload must not carry ${secret}`);
    }
    // The counters beside the stuffed fields are still read.
    assert.deepEqual(scan.sessions[0].tokens, { input: 100, output: 10, cacheRead: 1000, cacheCreation: 0 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ===========================================================================
// Fingerprint and home resolution
// ===========================================================================

test("isOfficialAntigravityCli: true when a transcript's first line has a numeric step_index and string type and created_at", () => {
  const home = freshHome();
  try {
    writeBrain(home, UUID_A, { plain: [userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" })] });
    assert.equal(isOfficialAntigravityCli(home), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("isOfficialAntigravityCli: false for a transcript-named file of another shape, and for a chunks-only folder", () => {
  const home = freshHome();
  try {
    // Right path, wrong shape: no step_index, no created_at.
    writeBrain(home, UUID_A, {
      full: [JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "2026-03-10T10:00:00.000Z" })],
    });
    // step_index present but as a string: not the documented shape either.
    writeBrain(home, UUID_B, {
      plain: [JSON.stringify({ step_index: "0", type: "USER_INPUT", created_at: "2026-03-10T10:00:00.000Z" })],
    });
    assert.equal(isOfficialAntigravityCli(home), false);

    // A valid-shaped line that lives only under logs/chunks is never read, so it cannot vouch for the store.
    const chunksOnly = freshHome();
    try {
      writeBrain(chunksOnly, UUID_A, { chunkFull: [userLine({ step: 0, ts: "2026-03-10T10:00:00.000Z" })] });
      assert.equal(isOfficialAntigravityCli(chunksOnly), false);
    } finally {
      rmSync(chunksOnly, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("isOfficialAntigravityCli: false for an empty or absent home, never throws", () => {
  const home = freshHome();
  try {
    assert.equal(isOfficialAntigravityCli(home), false);
    assert.equal(isOfficialAntigravityCli(join(home, "does-not-exist")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("antigravityHome: DF_ANTIGRAVITY_HOME wins; otherwise it is antigravity-cli under the Gemini home", () => {
  const saved = {
    DF_ANTIGRAVITY_HOME: process.env.DF_ANTIGRAVITY_HOME,
    DF_GEMINI_HOME: process.env.DF_GEMINI_HOME,
    GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
  };
  try {
    delete process.env.DF_ANTIGRAVITY_HOME;
    delete process.env.GEMINI_CLI_HOME;
    process.env.DF_GEMINI_HOME = join(tmpdir(), "fixture-gemini-home");
    assert.equal(
      antigravityHome(),
      join(tmpdir(), "fixture-gemini-home", "antigravity-cli"),
      "the default follows the Gemini home, so pinning DF_GEMINI_HOME keeps a test off the real store",
    );
    process.env.DF_ANTIGRAVITY_HOME = join(tmpdir(), "fixture-agy-home");
    assert.equal(antigravityHome(), join(tmpdir(), "fixture-agy-home"), "the dedicated override wins over the derived default");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("scan: with no explicit home it resolves through DF_ANTIGRAVITY_HOME", () => {
  const home = freshHome();
  const prev = process.env.DF_ANTIGRAVITY_HOME;
  process.env.DF_ANTIGRAVITY_HOME = home;
  try {
    writeBrain(home, UUID_A, {
      full: [plannerLine({ step: 1, ts: "2026-03-10T10:00:20.000Z", model: "agy-model-a", input: 9, cacheRead: 90, output: 1 })],
    });
    assert.equal(isOfficialAntigravityCli(), true);
    const scan = scanAntigravityCorpus(STATE);
    assert.equal(scan.sessions.length, 1);
    assert.equal(scan.sessions[0].toolSessionId, UUID_A);
  } finally {
    if (prev === undefined) delete process.env.DF_ANTIGRAVITY_HOME;
    else process.env.DF_ANTIGRAVITY_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});
