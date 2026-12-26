/**
 * How often the local views read the Codex store. A view call parses each rollout once,
 * however many folds it feeds, and a later call in the same process (the dashboard serves
 * every request from a fresh read) parses only the rollouts that changed since.
 *
 * Reads are counted at node:fs's createReadStream, the one function every rollout byte
 * comes through. This file runs in its own process (node --test isolates files), so the
 * counter touches no other test. Fixtures are synthetic (see codexFixtures.ts).
 * Run: npm test
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadState } from "../src/config.ts";
import { readAllHarnessSummaries, readLocalDayRows, readLocalProjectRows } from "../src/usageView.ts";
import { readShowcaseData } from "../src/superStart.ts";
import {
  ID_CHILD,
  ID_OTHER,
  ID_PARENT,
  MODEL_A,
  MODEL_B,
  codexHome,
  ctx,
  meta,
  rollout,
  rolloutPath,
  snap,
  writeRollout,
} from "./codexFixtures.ts";

const slash = (p: string) => p.replace(/\\/g, "/");

/** Stream opens per path since the last reset(). */
const opens = new Map<string, number>();
const realCreateReadStream = fs.createReadStream;
(fs as any).createReadStream = (path: any, ...rest: any[]) => {
  if (typeof path === "string") opens.set(slash(path), (opens.get(slash(path)) ?? 0) + 1);
  return (realCreateReadStream as any)(path, ...rest);
};
syncBuiltinESMExports();

function reset(): void {
  opens.clear();
}
function opened(path: string): number {
  return opens.get(slash(path)) ?? 0;
}
function totalOpens(): number {
  return [...opens.values()].reduce((a, b) => a + b, 0);
}

const NOW = Date.parse("2026-03-03T12:00:00.000Z");

// One call by model A on 2026-03-01: 90 input, 10 output.
const ONE_CALL = (id: string) => [
  meta("2026-03-01T10:00:00.000Z", { id }),
  ctx("2026-03-01T10:00:05.000Z", MODEL_A),
  snap("2026-03-01T10:00:10.000Z", [90, 0, 10], [90, 0, 10]),
];
// A second call by model A a minute later: 140 input, 10 output.
const SECOND_CALL = snap("2026-03-01T10:01:10.000Z", [240, 0, 20], [140, 0, 10]);

// A fork whose every line carries its creation instant: the parent's two lines copied, then
// one own call by model B (140 input, 10 output). Only the parent's own lines can tell the
// copy from the own call.
const FORK = rollout(
  meta("2026-03-02T12:00:00.000Z", { id: ID_CHILD, forked_from_id: ID_PARENT }),
  meta("2026-03-02T12:00:00.000Z", { id: ID_PARENT }),
  ctx("2026-03-02T12:00:00.000Z", MODEL_A),
  snap("2026-03-02T12:00:00.000Z", [90, 0, 10], [90, 0, 10]),
  ctx("2026-03-02T12:00:00.000Z", MODEL_B),
  snap("2026-03-02T12:00:00.000Z", [230, 0, 20], [140, 0, 10]),
);

async function codexTotals(): Promise<Map<string, number>> {
  const harnesses = await readAllHarnessSummaries(loadState());
  const codex = harnesses.find((h) => h.name === "Codex")!.summaries;
  return new Map(codex.map((s) => [s.toolSessionId, s.tokens.input + s.tokens.output + s.tokens.cacheRead]));
}

function dayTotal(rows: { day: string; total: number }[]): number {
  return rows.reduce((a, r) => a + r.total, 0);
}

test("local views: the per-model, per-day and per-project folds of one process share one read of each Codex rollout", async (t) => {
  const cx = codexHome(t);
  const a = writeRollout(rolloutPath(cx.root, ID_PARENT), rollout(...ONE_CALL(ID_PARENT)));
  const b = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl", "02"), rollout(...ONE_CALL(ID_OTHER)));

  reset();
  assert.deepEqual([...(await codexTotals()).entries()].sort(), [[ID_PARENT, 100], [ID_OTHER, 100]].sort());
  assert.equal(opened(a), 1);
  assert.equal(opened(b), 1);

  reset();
  assert.equal(dayTotal(await readLocalDayRows(NOW)), 200, "the day view counts the same two calls");
  await readLocalProjectRows();
  assert.equal(totalOpens(), 0, "the other folds re-read no rollout");
});

test("local views: one showcase read parses each Codex rollout once", async (t) => {
  const cx = codexHome(t);
  const a = writeRollout(rolloutPath(cx.root, ID_PARENT), rollout(...ONE_CALL(ID_PARENT)));
  const b = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl", "02"), rollout(...ONE_CALL(ID_OTHER)));

  // The rate-limit read opens the newest file by mtime; fix which one that is.
  const olderSec = Math.floor(Date.now() / 1000) - 3600;
  fs.utimesSync(a, olderSec, olderSec);

  reset();
  const data = await readShowcaseData(NOW);
  assert.equal(data.tokenTotal, 200);
  assert.equal(data.days.reduce((n, d) => n + d.tokens, 0), 200, "the day strip holds the same two calls");
  assert.equal(opened(a), 1, "the older rollout is parsed once for the model fold and the day fold together");
  assert.ok(opened(b) <= 2, "the newest rollout is parsed once, plus the rate-limit read of the newest file");
});

test("local views: a later call re-reads only the rollout that changed, and counts its new call", async (t) => {
  const cx = codexHome(t);
  const a = writeRollout(rolloutPath(cx.root, ID_PARENT), rollout(...ONE_CALL(ID_PARENT)));
  const b = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl", "02"), rollout(...ONE_CALL(ID_OTHER)));
  await codexTotals();

  reset();
  await codexTotals();
  assert.equal(totalOpens(), 0, "nothing changed, nothing is read");

  writeRollout(a, rollout(...ONE_CALL(ID_PARENT), SECOND_CALL));
  reset();
  const totals = await codexTotals();
  assert.equal(totals.get(ID_PARENT), 250, "the appended call is counted");
  assert.equal(totals.get(ID_OTHER), 100);
  assert.equal(opened(a), 1);
  assert.equal(opened(b), 0, "the unchanged rollout is not read again");
  assert.equal(dayTotal(await readLocalDayRows(NOW)), 350, "the day view sees the appended call too");
});

test("local views: a fork is read again when its parent appears or changes", async (t) => {
  const cx = codexHome(t);
  const fork = writeRollout(rolloutPath(cx.root, ID_CHILD, ".jsonl", "02"), FORK);

  assert.equal((await codexTotals()).get(ID_CHILD), 0, "with no parent on disk, everything at the creation instant is inherited");
  reset();
  await codexTotals();
  assert.equal(opened(fork), 0, "still no parent: the fork is not read again");

  const parent = writeRollout(rolloutPath(cx.root, ID_PARENT), rollout(...ONE_CALL(ID_PARENT)));
  reset();
  const withParent = await codexTotals();
  assert.equal(withParent.get(ID_PARENT), 100);
  assert.equal(withParent.get(ID_CHILD), 150, "the parent's lines mark the copy, so the fork's own call is credited");
  assert.ok(opened(fork) >= 1, "the fork is read again once its parent is on disk");

  reset();
  await codexTotals();
  assert.equal(totalOpens(), 0);

  // The parent gains the very call the fork holds: that call is now a copy in the fork.
  writeRollout(
    parent,
    rollout(...ONE_CALL(ID_PARENT), ctx("2026-03-01T10:01:00.000Z", MODEL_B), snap("2026-03-01T10:01:10.000Z", [230, 0, 20], [140, 0, 10])),
  );
  reset();
  const afterParentChange = await codexTotals();
  assert.equal(afterParentChange.get(ID_PARENT), 250);
  assert.equal(afterParentChange.get(ID_CHILD), 0, "the fork is judged against the parent as it is now");
  assert.ok(opened(fork) >= 1);
});

test("local views: a rollout that disappears leaves the totals", async (t) => {
  const cx = codexHome(t);
  writeRollout(rolloutPath(cx.root, ID_PARENT), rollout(...ONE_CALL(ID_PARENT)));
  const b = writeRollout(rolloutPath(cx.root, ID_OTHER, ".jsonl", "02"), rollout(...ONE_CALL(ID_OTHER)));
  assert.equal((await codexTotals()).size, 2);
  fs.rmSync(b);
  assert.deepEqual([...(await codexTotals()).keys()], [ID_PARENT]);
});
