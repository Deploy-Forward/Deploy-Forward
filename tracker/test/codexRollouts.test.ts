/**
 * Codex counting, at the file seams: summarizeFile on a temp directory,
 * findCodexTranscripts, and syncOnce against a recording ingest endpoint.
 *
 * Covers what the in-memory parser tests cannot: tokens landing on the UTC day of their
 * own call, compressed rollouts (rollout-*.jsonl.zst) read as a line stream, one copy
 * counted when a plain and a compressed copy coexist, history a fork copied from a parent
 * that is on disk, cursors for rollouts that hold no usage, and the one-time re-parse.
 *
 * Fixtures are synthetic (see codexFixtures.ts); expected numbers are worked out by hand.
 * Compressed fixtures are built at test time and those tests skip on a Node that cannot
 * compress. Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { constants as bufferConstants } from "node:buffer";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { PARSER_EPOCH, loadState } from "../src/config.ts";
import { parseCodexRollout } from "../src/codex.ts";
import { findCodexTranscripts, summarizeFile, syncOnce } from "../src/sync.ts";
import { readAllHarnessSummaries, readLatestCodexRateLimits, readLocalDayRows } from "../src/usageView.ts";
import {
  CAN_COMPRESS,
  ID_CHILD,
  ID_OTHER,
  ID_PARENT,
  MODEL_A,
  MODEL_B,
  STATE,
  codexHome,
  ctx,
  meta,
  rec,
  rollout,
  rolloutPath,
  settings,
  snap,
  uploadedById,
  userMessage,
  writeRollout,
  zstd,
} from "./codexFixtures.ts";

const NEEDS_ZSTD = { skip: CAN_COMPRESS ? false : "this Node cannot build a zstd fixture" };

const T = (o: { input?: number; output?: number; cacheRead?: number }) => ({
  input: o.input ?? 0,
  output: o.output ?? 0,
  cacheRead: o.cacheRead ?? 0,
  cacheCreation: 0,
});

const slash = (p: string) => p.replace(/\\/g, "/");
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function readState(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

// Three calls over two UTC days:
//   2026-03-01, model A: 90 input incl 40 cached, 10 output; then 130 incl 60 cached, 20 output
//   2026-03-02, model B: 140 input, none cached, 10 output
const TWO_DAYS = (id: string) => [
  meta("2026-03-01T10:00:00.000Z", { id }),
  ctx("2026-03-01T10:00:05.000Z", MODEL_A),
  snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
  snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]),
  ctx("2026-03-02T09:00:00.000Z", MODEL_B),
  snap("2026-03-02T09:00:20.000Z", [360, 100, 40], [140, 0, 10]),
];

// ---- Day slices -------------------------------------------------------------------------

test("codex days: each call's tokens land on the UTC day of that call, and the slices sum to the session", async () => {
  const path = writeRollout(rolloutPath(tmp("df-cx-days-"), ID_OTHER), rollout(...TWO_DAYS(ID_OTHER)));
  const s = await summarizeFile(path, STATE, "codex");
  assert.ok(s);
  assert.deepEqual(s.tokens, T({ input: 260, cacheRead: 100, output: 40 }));
  assert.deepEqual(
    [...s.models].sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: MODEL_A, ...T({ input: 120, cacheRead: 100, output: 30 }) },
      { id: MODEL_B, ...T({ input: 140, output: 10 }) },
    ],
  );
  assert.ok(s.days, "a session spanning two UTC days carries day slices");
  assert.deepEqual(
    s.days.map((d) => ({ day: d.day, tokens: d.tokens, models: d.models })),
    [
      { day: "2026-03-01", tokens: T({ input: 120, cacheRead: 100, output: 30 }), models: [{ id: MODEL_A, ...T({ input: 120, cacheRead: 100, output: 30 }) }] },
      { day: "2026-03-02", tokens: T({ input: 140, output: 10 }), models: [{ id: MODEL_B, ...T({ input: 140, output: 10 }) }] },
    ],
  );
});

test("codex days: a later day that holds no model call gets no tokens", async () => {
  const path = writeRollout(
    rolloutPath(tmp("df-cx-nocall-"), ID_OTHER),
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
      snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]),
      // the thread is reopened the next day and a prompt is typed, but no call is made
      userMessage("2026-03-02T09:00:00.000Z"),
    ),
  );
  const s = await summarizeFile(path, STATE, "codex");
  assert.ok(s?.days);
  assert.deepEqual(
    s.days.map((d) => ({ day: d.day, tokens: d.tokens, models: d.models })),
    [
      { day: "2026-03-01", tokens: T({ input: 120, cacheRead: 100, output: 30 }), models: [{ id: MODEL_A, ...T({ input: 120, cacheRead: 100, output: 30 }) }] },
      { day: "2026-03-02", tokens: T({}), models: undefined },
    ],
  );
});

test("codex days: a settings line appended a week later changes nothing", async () => {
  const dirA = tmp("df-cx-settings-a-");
  const dirB = tmp("df-cx-settings-b-");
  const without = await summarizeFile(writeRollout(rolloutPath(dirA, ID_OTHER), rollout(...TWO_DAYS(ID_OTHER))), STATE, "codex");
  const withSettings = await summarizeFile(
    writeRollout(rolloutPath(dirB, ID_OTHER), rollout(...TWO_DAYS(ID_OTHER), settings("2026-03-09T08:00:00.000Z"))),
    STATE,
    "codex",
  );
  assert.ok(without && withSettings);
  assert.equal(utcDay(withSettings.endedAt), "2026-03-02", "the session still ends on the day of its last call");
  assert.deepEqual(withSettings.days!.map((d) => d.day), ["2026-03-01", "2026-03-02"], "no slice for 2026-03-03 to 2026-03-09");
  assert.deepEqual(withSettings, without);
});

// ---- Reading ----------------------------------------------------------------------------

test("codex reading: U+2028 and U+2029 inside a JSON string do not split a line; CRLF line ends parse", async () => {
  const lines = [
    meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
    ctx("2026-03-01T10:00:05.000Z", MODEL_A),
    snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
    JSON.stringify({ timestamp: "2026-03-01T10:00:20.000Z", type: "response_item", payload: { text: "a\u2028b\u2029c" } }),
    snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]),
  ];
  assert.ok(lines[3].includes("\u2028"), "the separator is written raw, as a JSON serializer leaves it");
  for (const eol of ["\n", "\r\n"]) {
    const path = writeRollout(rolloutPath(tmp("df-cx-ls-"), ID_OTHER), lines.join(eol) + eol);
    const health = { unknownLines: 0, totalLines: 0 };
    const s = await summarizeFile(path, STATE, "codex", [], health);
    assert.deepEqual(health, { unknownLines: 0, totalLines: 5 });
    assert.deepEqual(s?.tokens, T({ input: 120, cacheRead: 100, output: 30 }));
  }
});

test("codex reading: a rollout larger than one read chunk, with lines that straddle chunk boundaries, parses like the same content in memory", async () => {
  // Two-byte characters, at both byte alignments, so a chunk boundary lands inside a
  // character as well as inside a line.
  const pad = (prefix: string) =>
    JSON.stringify({ timestamp: "2026-03-01T10:00:20.000Z", type: "response_item", payload: { text: prefix + "\u00e9".repeat(100_000) } });
  const content = rollout(
    meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
    ctx("2026-03-01T10:00:05.000Z", MODEL_A),
    snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
    pad(""),
    pad("x"),
    snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]),
  );
  const path = writeRollout(rolloutPath(tmp("df-cx-chunks-"), ID_OTHER), content);
  assert.ok(statSync(path).size > 400_000);
  const health = { unknownLines: 0, totalLines: 0 };
  const s = await summarizeFile(path, STATE, "codex", [], health);
  assert.deepEqual(health, { unknownLines: 0, totalLines: 6 });
  assert.deepEqual(s?.tokens, T({ input: 120, cacheRead: 100, output: 30 }));
  const inMemory = parseCodexRollout(content);
  assert.deepEqual(s?.tokens, inMemory.tokens);
  assert.deepEqual(s?.models, inMemory.models);
});

test("codex reading: a compressed rollout gives the same summary as its plain copy", NEEDS_ZSTD, async () => {
  const content = rollout(...TWO_DAYS(ID_OTHER));
  const plain = await summarizeFile(writeRollout(rolloutPath(tmp("df-cx-plain-"), ID_OTHER), content), STATE, "codex");
  const health = { unknownLines: 0, totalLines: 0 };
  const packed = await summarizeFile(
    writeRollout(rolloutPath(tmp("df-cx-zst-"), ID_OTHER, ".jsonl.zst"), zstd(content)),
    STATE,
    "codex",
    [],
    health,
  );
  assert.ok(packed, "a .jsonl.zst rollout is read");
  assert.deepEqual(health, { unknownLines: 0, totalLines: 6 });
  assert.deepEqual(packed.tokens, T({ input: 260, cacheRead: 100, output: 40 }));
  assert.deepEqual(packed, plain);
});

test("codex reading: a rollout with no session id falls back to its file name without either suffix", NEEDS_ZSTD, async () => {
  const content = rollout(
    ctx("2026-03-01T10:00:05.000Z", MODEL_A),
    snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
  );
  const dir = tmp("df-cx-noid-");
  const plain = await summarizeFile(writeRollout(join(dir, "a", "rollout-no-meta.jsonl"), content), STATE, "codex");
  const packed = await summarizeFile(writeRollout(join(dir, "b", "rollout-no-meta.jsonl.zst"), zstd(content)), STATE, "codex");
  assert.equal(plain?.toolSessionId, "rollout-no-meta", "plain: .jsonl stripped");
  assert.equal(packed?.toolSessionId, "rollout-no-meta", "compressed: .jsonl.zst stripped");
});

test(
  "codex reading: a compressed rollout whose plain size exceeds the longest string Node can hold is still read",
  {
    skip: !CAN_COMPRESS
      ? "this Node cannot build a zstd fixture"
      : bufferConstants.MAX_STRING_LENGTH > 2 ** 30
        ? "the string limit on this Node is too large to exceed cheaply"
        : false,
  },
  async () => {
    // Highly repetitive filler, so the file is a few hundred kilobytes on disk while its
    // plain form is past the string limit: a whole-file string cannot hold it.
    const fillerLine = JSON.stringify({ timestamp: "2026-03-01T10:00:20.000Z", type: "response_item", payload: { text: "x".repeat(1 << 20) } }) + "\n";
    const fillerLines = Math.ceil(bufferConstants.MAX_STRING_LENGTH / fillerLine.length) + 1;
    const filler = Buffer.from(fillerLine, "utf8");
    function* plainChunks() {
      yield Buffer.from(
        rollout(
          meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
          ctx("2026-03-01T10:00:05.000Z", MODEL_A),
          snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
        ),
        "utf8",
      );
      for (let i = 0; i < fillerLines; i++) yield filler;
      yield Buffer.from(rollout(snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20])), "utf8");
    }
    const path = rolloutPath(tmp("df-cx-huge-"), ID_OTHER, ".jsonl.zst");
    mkdirSync(dirname(path), { recursive: true });
    await pipeline(Readable.from(plainChunks()), (zlib as any).createZstdCompress(), createWriteStream(path));
    assert.ok(statSync(path).size < 8 * 1024 * 1024, "the fixture stays small on disk");

    const health = { unknownLines: 0, totalLines: 0 };
    const s = await summarizeFile(path, STATE, "codex", [], health);
    assert.ok(s, "the rollout is read to the end");
    assert.deepEqual(health, { unknownLines: 0, totalLines: fillerLines + 4 });
    assert.deepEqual(s.tokens, T({ input: 120, cacheRead: 100, output: 30 }));
  },
);

// ---- Discovery --------------------------------------------------------------------------

test("findCodexTranscripts: finds compressed rollouts, and returns one path when a plain and a compressed copy coexist", () => {
  const root = tmp("df-cx-find-");
  const day = join(root, "2026", "03", "01");
  mkdirSync(day, { recursive: true });
  const put = (name: string, mtime: string) => {
    const p = join(day, name);
    writeFileSync(p, "placeholder");
    utimesSync(p, new Date(mtime), new Date(mtime));
  };
  const older = "2026-03-01T10:00:00.000Z";
  const newer = "2026-03-05T10:00:00.000Z";
  put("rollout-a-lone.jsonl.zst", older);
  put("rollout-b-plain-newer.jsonl", newer);
  put("rollout-b-plain-newer.jsonl.zst", older);
  put("rollout-c-packed-newer.jsonl", older);
  put("rollout-c-packed-newer.jsonl.zst", newer);
  put("rollout-d-tie.jsonl", older);
  put("rollout-d-tie.jsonl.zst", older);
  put("notes.jsonl.zst", older);
  put("rollout-e.json.zst", older);

  assert.deepEqual(
    findCodexTranscripts(root).map((p) => basename(p)).sort(),
    [
      "rollout-a-lone.jsonl.zst",
      "rollout-b-plain-newer.jsonl",
      "rollout-c-packed-newer.jsonl.zst",
      "rollout-d-tie.jsonl",
    ],
    "the newer copy wins, and the plain file on a tie",
  );
});

test("syncOnce: a plain and a compressed copy of one rollout upload one session and keep one cursor", async (t) => {
  const cx = codexHome(t);
  const content = rollout(...TWO_DAYS(ID_OTHER));
  const packedPath = rolloutPath(cx.root, ID_OTHER, ".jsonl.zst");
  writeRollout(packedPath, CAN_COMPRESS ? zstd(content) : "placeholder");
  utimesSync(packedPath, new Date("2026-03-03T00:00:00.000Z"), new Date("2026-03-03T00:00:00.000Z"));
  const plainPath = writeRollout(rolloutPath(cx.root, ID_OTHER), content);
  utimesSync(plainPath, new Date("2026-03-04T00:00:00.000Z"), new Date("2026-03-04T00:00:00.000Z"));
  // A cursor left behind from when the compressed copy was the only one.
  const seeded = readState(cx.statePath);
  seeded.cursors[packedPath] = { byteOffset: statSync(packedPath).size };
  writeFileSync(cx.statePath, JSON.stringify(seeded));

  const n = await syncOnce();
  assert.equal(n, 1);
  assert.equal(cx.calls.length, 1);
  assert.equal(cx.calls[0].sessions.length, 1);
  assert.deepEqual(cx.calls[0].sessions[0].tokens, T({ input: 260, cacheRead: 100, output: 40 }));
  assert.deepEqual(
    Object.keys(readState(cx.statePath).cursors).map(slash),
    [slash(plainPath)],
    "the copy that was not counted keeps no cursor",
  );
});

test("syncOnce: a compressed Codex rollout uploads once, with its tokens on their own days, and no-ops when unchanged", NEEDS_ZSTD, async (t) => {
  const cx = codexHome(t);
  const path = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl.zst"), zstd(rollout(...TWO_DAYS(ID_OTHER))));

  const n = await syncOnce();
  assert.equal(n, 1);
  const s = cx.calls[0].sessions[0];
  assert.equal(s.tool, "codex");
  assert.equal(s.toolSessionId, ID_OTHER);
  assert.deepEqual(s.tokens, T({ input: 260, cacheRead: 100, output: 40 }));
  assert.deepEqual(
    s.days.map((d: any) => [d.day, d.tokens]),
    [
      ["2026-03-01", T({ input: 120, cacheRead: 100, output: 30 })],
      ["2026-03-02", T({ input: 140, output: 10 })],
    ],
  );
  const state = readState(cx.statePath);
  assert.deepEqual(Object.keys(state.cursors).map(slash), [slash(path)]);
  assert.equal(state.scanHealth.codex.unknownLines, 0);
  assert.equal(state.scanHealth.codex.totalLines, 6);
  assert.ok(!state.scanHealth.codex.compressedSkipped, "nothing was skipped: this Node reads zstd");

  assert.equal(await syncOnce(), 0);
  assert.equal(cx.calls.length, 1, "an unchanged compressed rollout makes no request");
});

test("usage view: a compressed Codex rollout is counted, and its rate limits are read", NEEDS_ZSTD, async (t) => {
  const cx = codexHome(t);
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  writeRollout(
    rolloutPath(cx.root, ID_OTHER, ".jsonl.zst"),
    zstd(
      rollout(
        ...TWO_DAYS(ID_OTHER),
        JSON.stringify({
          timestamp: "2026-03-02T09:00:21.000Z",
          type: "event_msg",
          payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_at: resetsAt } } },
        }),
      ),
    ),
  );

  const harnesses = await readAllHarnessSummaries(loadState());
  const codex = harnesses.flatMap((h) => h.summaries).filter((s) => s.tool === "codex");
  assert.equal(codex.length, 1, "the terminal view reads the same rollouts the upload path does");
  assert.deepEqual(codex[0].tokens, T({ input: 260, cacheRead: 100, output: 40 }));

  const limits = await readLatestCodexRateLimits();
  assert.equal(limits?.primary?.usedPercent, 12.5);
  assert.equal(limits?.primary?.windowMinutes, 300);
});

// ---- Forks and copied history -----------------------------------------------------------

// The parent thread: two calls by model A, 90 input / 10 output, then 140 input / 10 output.
const PARENT = rollout(
  meta("2026-03-01T10:00:00.000Z", { id: ID_PARENT }),
  ctx("2026-03-01T10:00:05.000Z", MODEL_A),
  snap("2026-03-01T10:00:10.000Z", [90, 0, 10], [90, 0, 10]),
  snap("2026-03-01T10:00:40.000Z", [230, 0, 20], [140, 0, 10]),
);

/** A fork created at 2026-03-02T12:00:00Z that begins with a copy of the parent's lines,
 * re-stamped at the given offsets, optionally followed by one own call by model B
 * (140 input, 10 output). */
function copyingFork(stamps: { copied: string[]; own?: string }): string {
  const [c0, c1, c2, c3] = stamps.copied;
  return rollout(
    meta("2026-03-02T12:00:00.000Z", { id: ID_CHILD, forked_from_id: ID_PARENT }),
    meta(c0, { id: ID_PARENT }),
    ctx(c1, MODEL_A),
    snap(c2, [90, 0, 10], [90, 0, 10]),
    snap(c3, [230, 0, 20], [140, 0, 10]),
    ...(stamps.own ? [ctx(stamps.own, MODEL_B), snap(stamps.own, [370, 0, 30], [140, 0, 10])] : []),
  );
}

const COPIED_SOON_AFTER = ["2026-03-02T12:00:00.050Z", "2026-03-02T12:00:00.060Z", "2026-03-02T12:00:00.100Z", "2026-03-02T12:00:00.200Z"];
const ALL_AT_CREATION = Array(4).fill("2026-03-02T12:00:00.000Z") as string[];

async function assertForkCountsOnlyItsOwnCall(cx: ReturnType<typeof codexHome>): Promise<void> {
  const n = await syncOnce();
  assert.equal(n, 2);
  const sent = uploadedById(cx.calls);
  assert.deepEqual([...sent.keys()].sort(), [ID_PARENT, ID_CHILD].sort());
  assert.deepEqual(sent.get(ID_PARENT).tokens, T({ input: 230, output: 20 }), "the parent keeps its two calls");
  assert.deepEqual(sent.get(ID_PARENT).models, [{ id: MODEL_A, ...T({ input: 230, output: 20 }) }]);
  assert.deepEqual(sent.get(ID_CHILD).tokens, T({ input: 140, output: 10 }), "the fork holds its one own call");
  assert.deepEqual(
    sent.get(ID_CHILD).models,
    [{ id: MODEL_B, ...T({ input: 140, output: 10 }) }],
    "the parent's calls are neither counted again nor relabelled as the fork's model",
  );
  assert.equal(sent.get(ID_CHILD).messageCount, 1);

  assert.equal(await syncOnce(), 0, "a second pass with nothing changed uploads nothing");
  assert.equal(cx.calls.length, 1);
}

test("syncOnce: history a fork copied from its parent is counted once, in the parent", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), PARENT);
  writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: COPIED_SOON_AFTER, own: "2026-03-02T12:00:05.000Z" }));
  await assertForkCountsOnlyItsOwnCall(cx);
});

test("syncOnce: when every fork line carries the creation instant, the parent's own lines decide what was copied", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), PARENT);
  writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: ALL_AT_CREATION, own: "2026-03-02T12:00:00.000Z" }));
  await assertForkCountsOnlyItsOwnCall(cx);
});

test("syncOnce: a fork's copied history is recognised against a compressed parent", NEEDS_ZSTD, async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT, ".jsonl.zst"), zstd(PARENT));
  writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: ALL_AT_CREATION, own: "2026-03-02T12:00:00.000Z" }));
  await assertForkCountsOnlyItsOwnCall(cx);
});

test("syncOnce: a fork stamped entirely at its creation instant, with its parent gone, uploads a zeroed record", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: ALL_AT_CREATION, own: "2026-03-02T12:00:00.000Z" }));

  const n = await syncOnce();
  assert.equal(n, 1, "the record is still sent, so an earlier inflated upload is overwritten");
  const s = cx.calls[0].sessions[0];
  assert.equal(s.toolSessionId, ID_CHILD);
  assert.deepEqual(s.tokens, T({}));
  assert.deepEqual(s.models, []);
  assert.equal(s.messageCount, 0, "the server's folds skip a record with no messages");
});

test("syncOnce: a fork that is nothing but copied history uploads a zeroed record, once", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), PARENT);
  writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: COPIED_SOON_AFTER }));

  const n = await syncOnce();
  assert.equal(n, 2);
  const sent = uploadedById(cx.calls);
  assert.deepEqual(sent.get(ID_PARENT).tokens, T({ input: 230, output: 20 }));
  assert.deepEqual(sent.get(ID_CHILD).tokens, T({}));
  assert.deepEqual(sent.get(ID_CHILD).models, []);
  assert.equal(sent.get(ID_CHILD).messageCount, 0);
  assert.ok(readState(cx.statePath).threadDigests[`codex_${ID_CHILD}`], "its digest is kept like any other session's");

  assert.equal(await syncOnce(), 0);
  assert.equal(cx.calls.length, 1);
});

// ---- Session identity -------------------------------------------------------------------

test("codex identity: a rollout whose file name carries a different thread id than its session_meta is keyed by the file name", async () => {
  const path = writeRollout(
    rolloutPath(tmp("df-cx-id-"), ID_OTHER),
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_PARENT }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
    ),
  );
  const s = await summarizeFile(path, STATE, "codex");
  assert.equal(s?.toolSessionId, ID_OTHER);
});

test("syncOnce: a second rollout that continues the same thread id is its own session and credits only its own call", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), PARENT);
  writeRollout(
    rolloutPath(cx.root, ID_OTHER, ".jsonl", "02"),
    rollout(
      // same thread id as the first file; the ordinal continues where that file stopped
      meta("2026-03-02T12:00:00.000Z", { id: ID_PARENT, ordinal: 40 }),
      ctx("2026-03-02T12:00:10.000Z", MODEL_A),
      // a verbatim re-emit of the first file's last snapshot
      snap("2026-03-02T12:00:20.000Z", [230, 0, 20], [140, 0, 10]),
      // the one call made in this file: 100 input, 5 output
      rec("2026-03-02T12:01:00.000Z", "resp-1", [100, 0, 5]),
      snap("2026-03-02T12:01:01.000Z", [330, 0, 25], [100, 0, 5]),
    ),
  );

  const n = await syncOnce();
  assert.equal(n, 2, "two rollouts, two session ids: neither overwrites the other");
  const sent = uploadedById(cx.calls);
  assert.deepEqual([...sent.keys()].sort(), [ID_PARENT, ID_OTHER].sort());
  assert.deepEqual(sent.get(ID_PARENT).tokens, T({ input: 230, output: 20 }));
  assert.deepEqual(sent.get(ID_OTHER).tokens, T({ input: 100, output: 5 }));
});

// ---- Cursors, epoch, scan health --------------------------------------------------------

test("syncOnce: a Codex rollout with no token event gets a cursor and is not read again", async (t) => {
  const cx = codexHome(t);
  const noUsage = rollout(
    meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
    userMessage("2026-03-01T10:00:05.000Z"),
  );
  const withUsage = rollout(
    meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
    ctx("2026-03-01T10:00:05.000Z", MODEL_A),
    snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
  );
  // Blank lines are skipped by the parser, so padding with them changes only the size.
  const size = Buffer.byteLength(withUsage, "utf8");
  const path = writeRollout(rolloutPath(cx.root, ID_OTHER), noUsage + "\n".repeat(size - Buffer.byteLength(noUsage, "utf8")));
  assert.equal(statSync(path).size, size);

  assert.equal(await syncOnce(), 0, "no usage, no session");
  assert.equal(cx.calls.length, 0);
  assert.deepEqual(readState(cx.statePath).cursors[path], { byteOffset: size }, "read to the end, so it has a cursor");

  // Same path, same byte size, different content: the only way this pass could upload a
  // session is by reading the file again.
  writeFileSync(path, withUsage);
  assert.equal(await syncOnce(), 0, "the cursor matches the size, so the rollout is not re-read");
  assert.equal(cx.calls.length, 0);
});

test("loadState: state written under the previous parser epoch drops its cursors, digests and scan health", (t) => {
  assert.ok(PARSER_EPOCH >= 18, `the Codex counting change needs every machine to re-parse once; PARSER_EPOCH is ${PARSER_EPOCH}`);
  codexHome(t, {
    state: {
      parserEpoch: 17,
      cursors: { "/somewhere/rollout-x.jsonl": { byteOffset: 10 } },
      threadDigests: { "codex_sess-x": "0".repeat(64) },
      scanHealth: { codex: { unknownLines: 0, totalLines: 4, at: Date.now() } },
    },
  });
  const state = loadState();
  assert.deepEqual(state.cursors, {});
  assert.deepEqual(state.threadDigests, {});
  assert.equal(state.scanHealth, undefined);
  assert.equal(state.parserEpoch, PARSER_EPOCH);
});

test("loadState: scan health keeps a well-formed compressedSkipped count and drops a malformed one", (t) => {
  const at = Date.now();
  codexHome(t, {
    state: {
      scanHealth: {
        codex: { unknownLines: 0, totalLines: 4, at, compressedSkipped: 2 },
        grok: { unknownLines: 0, totalLines: 4, at, compressedSkipped: -1 },
        pi: { unknownLines: 0, totalLines: 4, at, compressedSkipped: "2" },
      },
    },
  });
  const health = loadState().scanHealth as Record<string, Record<string, unknown>>;
  assert.deepEqual(health.codex, { unknownLines: 0, totalLines: 4, at, compressedSkipped: 2 });
  assert.deepEqual(health.grok, { unknownLines: 0, totalLines: 4, at });
  assert.deepEqual(health.pi, { unknownLines: 0, totalLines: 4, at });
});

// ---- Damaged and unusual compressed files -------------------------------------------------

test("codex reading: a compressed rollout cut short is rejected, never summarized from its first part", NEEDS_ZSTD, async () => {
  const dir = tmp("df-codex-cut-");
  // Incompressible padding keeps the frame large enough to cut well inside its data.
  const padding = JSON.stringify({ timestamp: "2026-03-01T10:00:06.000Z", type: "pad", payload: { id: [...Array(400)].map((_, i) => (i * 2654435761) % 4294967296) } });
  const whole = zstd(rollout(...TWO_DAYS(ID_OTHER).slice(0, 3), padding, ...TWO_DAYS(ID_OTHER).slice(3)));
  const cut = writeRollout(rolloutPath(dir, ID_OTHER, ".jsonl.zst"), whole.subarray(0, whole.length - 20));
  await assert.rejects(Promise.resolve(summarizeFile(cut, STATE, "codex")));
  const half = writeRollout(rolloutPath(dir, ID_PARENT, ".jsonl.zst"), whole.subarray(0, Math.floor(whole.length / 2)));
  await assert.rejects(Promise.resolve(summarizeFile(half, STATE, "codex")));
});

test("codex reading: an empty file and a file that is not zstd, both named .jsonl.zst, are rejected", async () => {
  const dir = tmp("df-codex-bad-");
  const empty = writeRollout(rolloutPath(dir, ID_OTHER, ".jsonl.zst"), Buffer.alloc(0));
  await assert.rejects(Promise.resolve(summarizeFile(empty, STATE, "codex")));
  const plainText = writeRollout(rolloutPath(dir, ID_PARENT, ".jsonl.zst"), rollout(...TWO_DAYS(ID_PARENT)));
  await assert.rejects(Promise.resolve(summarizeFile(plainText, STATE, "codex")));
});

test("codex reading: a compressed rollout made of several frames, with a skippable frame between them, is read to its end", NEEDS_ZSTD, async () => {
  const dir = tmp("df-codex-frames-");
  const lines = TWO_DAYS(ID_OTHER);
  // A skippable frame: magic 0x184D2A50, a 4-byte length, then that many bytes to ignore.
  const skippable = Buffer.concat([Buffer.from([0x50, 0x2a, 0x4d, 0x18, 5, 0, 0, 0]), Buffer.from("xxxxx")]);
  // The second frame starts in the middle of a line.
  const text = rollout(...lines);
  const at = text.indexOf("2026-03-02T09:00:20.000Z") + 7;
  const path = writeRollout(
    rolloutPath(dir, ID_OTHER, ".jsonl.zst"),
    Buffer.concat([zstd(text.slice(0, at)), skippable, zstd(text.slice(at))]),
  );
  const s = await summarizeFile(path, STATE, "codex");
  assert.deepEqual(s?.tokens, T({ input: 260, cacheRead: 100, output: 40 }), "all three calls, including the one in the second frame");
  assert.equal(s?.messageCount, 3);
});

test("syncOnce: a compressed rollout cut short uploads nothing and keeps no cursor; the whole file uploads on a later pass", NEEDS_ZSTD, async (t) => {
  const cx = codexHome(t);
  const whole = zstd(rollout(...TWO_DAYS(ID_OTHER)));
  const path = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl.zst"), whole.subarray(0, whole.length - 5));

  assert.equal(await syncOnce(), 0);
  assert.equal(cx.calls.length, 0);
  assert.deepEqual(Object.keys(readState(cx.statePath).cursors), []);

  writeRollout(path, whole);
  assert.equal(await syncOnce(), 1);
  assert.deepEqual(cx.calls[0].sessions[0].tokens, T({ input: 260, cacheRead: 100, output: 40 }));
});

// ---- A parent that cannot be read yet -----------------------------------------------------

test("syncOnce: a fork judged while its parent could not be read is judged again once the parent reads", NEEDS_ZSTD, async (t) => {
  const cx = codexHome(t);
  const parentZst = zstd(PARENT);
  const parent = writeRollout(rolloutPath(cx.root, ID_PARENT, ".jsonl.zst"), parentZst.subarray(0, parentZst.length - 5));
  const fork = writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), copyingFork({ copied: ALL_AT_CREATION, own: "2026-03-02T12:00:00.000Z" }));

  // The parent is on disk but cut short, so the fork cannot tell its own call from the copy.
  assert.equal(await syncOnce(), 1);
  assert.deepEqual(uploadedById(cx.calls).get(ID_CHILD).tokens, T({}), "counted low, never twice");
  assert.deepEqual(Object.keys(readState(cx.statePath).cursors), [], "neither rollout is settled");

  assert.equal(await syncOnce(), 0, "judged again, same answer, nothing sent");

  // The parent finishes writing. The fork's file has not changed.
  writeRollout(parent, parentZst);
  assert.equal(await syncOnce(), 2);
  const sent = uploadedById(cx.calls);
  assert.deepEqual(sent.get(ID_PARENT).tokens, T({ input: 230, output: 20 }));
  assert.deepEqual(sent.get(ID_CHILD).tokens, T({ input: 140, output: 10 }), "the fork's own call is credited now");
  assert.deepEqual(sent.get(ID_CHILD).models, [{ id: MODEL_B, ...T({ input: 140, output: 10 }) }]);
  assert.deepEqual(Object.keys(readState(cx.statePath).cursors).map(slash).sort(), [slash(parent), slash(fork)].sort());

  assert.equal(await syncOnce(), 0);
});

// ---- A rollout that owns no call ----------------------------------------------------------

test("syncOnce: a fork that is nothing but copied history uploads no activity either", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), PARENT);
  // The copied lines are stamped over two days; none of that time is the fork's own.
  writeRollout(
    rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"),
    rollout(
      meta("2026-03-02T23:59:59.900Z", { id: ID_CHILD, forked_from_id: ID_PARENT }),
      meta("2026-03-02T23:59:59.950Z", { id: ID_PARENT }),
      ctx("2026-03-02T23:59:59.960Z", MODEL_A),
      snap("2026-03-03T00:00:00.100Z", [90, 0, 10], [90, 0, 10]),
      snap("2026-03-03T00:00:00.200Z", [230, 0, 20], [140, 0, 10]),
    ),
  );

  assert.equal(await syncOnce(), 2);
  const s = uploadedById(cx.calls).get(ID_CHILD);
  assert.equal(s.messageCount, 0);
  assert.deepEqual(s.tokens, T({}));
  assert.equal(s.wallMs, 0);
  assert.equal(s.activeMs, 0);
  assert.equal(s.idleMs, 0);
  assert.equal(s.turns, 0);
  assert.equal(s.endedAt, s.startedAt);
  assert.equal(s.startedAt, Date.parse("2026-03-02T23:59:59.900Z"));
  assert.equal(s.days, undefined);
});

// ---- A call with no readable time ---------------------------------------------------------

test("usage views: a call whose timestamp does not parse is in the day view too, on the rollout's last day", async (t) => {
  const cx = codexHome(t);
  const undated = JSON.parse(snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]));
  undated.timestamp = "not a time";
  writeRollout(
    rolloutPath(cx.root, ID_OTHER),
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_OTHER }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
      JSON.stringify(undated),
      ctx("2026-03-03T10:00:00.000Z", MODEL_A),
    ),
  );

  const codex = (await readAllHarnessSummaries(loadState())).flatMap((h) => h.summaries).filter((s) => s.tool === "codex");
  assert.deepEqual(codex[0].tokens, T({ input: 120, cacheRead: 100, output: 30 }), "both calls are in the per-model view");
  assert.deepEqual(
    codex[0].days?.map((d) => [d.day, d.tokens.input + d.tokens.cacheRead + d.tokens.output]),
    [["2026-03-01", 100], ["2026-03-02", 0], ["2026-03-03", 150]],
    "the session puts the undated call on its last day",
  );

  const days = await readLocalDayRows(Date.parse("2026-03-03T12:00:00.000Z"));
  assert.equal(days.reduce((n, d) => n + d.total, 0), 250, "and both are in the day view: 100 + 150");
  const byTotal = days.map((d) => d.total).sort((a, b) => a - b);
  assert.deepEqual(byTotal, [100, 150], "the undated call sits on the day of the rollout's last line, not with the dated one");
});
