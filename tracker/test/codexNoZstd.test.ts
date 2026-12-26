/**
 * Compressed Codex rollouts on a Node without built-in zstd: the pass completes, plain
 * rollouts still upload, compressed ones are skipped without a cursor (so a later Node
 * that can read them picks them up), and scan health says how many were skipped.
 *
 * This file runs in its own process (node --test isolates files), which is what lets the
 * first import below remove zstd decompression before the tracker loads. Run: npm test
 */
import "./withoutZstd.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, utimesSync } from "node:fs";
import {
  CAN_COMPRESS,
  ID_CHILD,
  ID_OTHER,
  ID_PARENT,
  MODEL_A,
  codexHome,
  ctx,
  meta,
  rollout,
  rolloutPath,
  snap,
  uploadedById,
  writeRollout,
  zstd,
} from "./codexFixtures.ts";
import { findCodexTranscripts, syncOnce } from "../src/sync.ts";

function oneCall(id: string): string {
  return rollout(
    meta("2026-03-01T10:00:00.000Z", { id }),
    ctx("2026-03-01T10:00:05.000Z", MODEL_A),
    snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
  );
}

test(
  "syncOnce without zstd: compressed Codex rollouts are skipped and counted, the plain one still uploads",
  { skip: CAN_COMPRESS ? false : "this Node cannot build a zstd fixture" },
  async (t) => {
    const cx = codexHome(t);
    const plain = writeRollout(rolloutPath(cx.root, ID_PARENT), oneCall(ID_PARENT));
    writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl.zst"), zstd(oneCall(ID_CHILD)));
    writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl.zst", "02"), zstd(oneCall(ID_OTHER)));

    assert.equal(findCodexTranscripts(cx.root).length, 3, "compressed rollouts are still discovered");

    const n = await syncOnce();
    assert.equal(n, 1, "only the plain rollout produced a session");
    assert.deepEqual([...uploadedById(cx.calls).keys()], [ID_PARENT]);

    const state = JSON.parse(readFileSync(cx.statePath, "utf8"));
    assert.equal(state.scanHealth.codex.compressedSkipped, 2);
    const cursorPaths = Object.keys(state.cursors).map((p) => p.replace(/\\/g, "/"));
    assert.deepEqual(cursorPaths, [plain.replace(/\\/g, "/")], "no cursor for a rollout that was not read");

    // A second pass still cannot read them: nothing uploads, and the count is reported again.
    const n2 = await syncOnce();
    assert.equal(n2, 0);
    assert.equal(cx.calls.length, 1);
    const state2 = JSON.parse(readFileSync(cx.statePath, "utf8"));
    assert.equal(state2.scanHealth.codex.compressedSkipped, 2, "written on a pass that re-parsed nothing");
    assert.equal(state2.scanHealth.codex.totalLines, state.scanHealth.codex.totalLines, "line counters carried over");
  },
);

test(
  "without zstd: of a plain and a newer compressed copy of one rollout, the plain copy is the one counted",
  { skip: CAN_COMPRESS ? false : "this Node cannot build a zstd fixture" },
  async (t) => {
    const cx = codexHome(t);
    const plain = writeRollout(rolloutPath(cx.root, ID_PARENT), oneCall(ID_PARENT));
    const compressed = writeRollout(rolloutPath(cx.root, ID_PARENT, ".jsonl.zst"), zstd(oneCall(ID_PARENT)));
    utimesSync(plain, new Date("2026-03-01T10:00:00Z"), new Date("2026-03-01T10:00:00Z"));
    utimesSync(compressed, new Date("2026-03-05T10:00:00Z"), new Date("2026-03-05T10:00:00Z"));

    assert.deepEqual(findCodexTranscripts(cx.root).map((p) => p.replace(/\\/g, "/")), [plain.replace(/\\/g, "/")]);

    assert.equal(await syncOnce(), 1, "the readable copy uploads");
    assert.deepEqual([...uploadedById(cx.calls).keys()], [ID_PARENT]);
    const state = JSON.parse(readFileSync(cx.statePath, "utf8"));
    assert.equal(state.scanHealth.codex.compressedSkipped, undefined, "nothing was skipped: the rollout was read");
  },
);
