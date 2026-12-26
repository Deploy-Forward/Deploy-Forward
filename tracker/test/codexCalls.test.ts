/**
 * Codex counting, at the parser seam (parseCodexRollout over in-memory content).
 *
 * The unit is the model call. Each call in a rollout is credited exactly once, to the
 * model that served it, at its own line's timestamp. A cumulative total a rollout starts
 * from, a snapshot that repeats a total, and a token event copied in from another rollout
 * are not calls. Session tokens are the sum of the per-model buckets.
 *
 * Fixtures are synthetic (see codexFixtures.ts). Every expected number below is worked out
 * by hand from the fixture in the comment beside it, never recomputed from the parser.
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCodexRollout } from "../src/codex.ts";
import {
  MODEL_A,
  MODEL_B,
  ID_CHILD,
  ID_PARENT,
  compacted,
  ctx,
  meta,
  rec,
  rollout,
  settings,
  snap,
  totalsOnly,
} from "./codexFixtures.ts";

const T = (o: { input?: number; output?: number; cacheRead?: number }) => ({
  input: o.input ?? 0,
  output: o.output ?? 0,
  cacheRead: o.cacheRead ?? 0,
  cacheCreation: 0,
});

function byModel(p: { models: { id: string; input: number; output: number; cacheRead: number; cacheCreation: number }[] }) {
  const out: Record<string, ReturnType<typeof T>> = {};
  for (const m of p.models) out[m.id] = { input: m.input, output: m.output, cacheRead: m.cacheRead, cacheCreation: m.cacheCreation };
  return out;
}

// Two calls by one model:
//   call 1: 90 input incl 40 cached, 10 output  -> fresh 50, cacheRead 40, output 10
//   call 2: 130 input incl 60 cached, 20 output -> fresh 70, cacheRead 60, output 20
const TWO_CALLS = [
  meta("2026-03-01T10:00:00.000Z", { id: "sess-two" }),
  ctx("2026-03-01T10:00:05.000Z", MODEL_A),
  snap("2026-03-01T10:00:10.000Z", [90, 40, 10, 4], [90, 40, 10, 4]),
  snap("2026-03-01T10:00:40.000Z", [220, 100, 30, 10], [130, 60, 20, 6]),
];

test("codex calls: each new snapshot credits its own last call; input is fresh input, cache reads apart", () => {
  const p = parseCodexRollout(rollout(...TWO_CALLS));
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 120, cacheRead: 100, output: 30 }) });
  assert.deepEqual(p.tokens, T({ input: 120, cacheRead: 100, output: 30 }), "session tokens are the sum of the model buckets");
  assert.equal(p.thinkingTokens, 10, "reasoning 4 + 6, kept apart from output");
  assert.equal(p.messageCount, 2, "one per credited call");
  assert.deepEqual(p.usageEvents, [
    { ts: Date.parse("2026-03-01T10:00:10.000Z"), model: MODEL_A, tokens: T({ input: 50, cacheRead: 40, output: 10 }) },
    { ts: Date.parse("2026-03-01T10:00:40.000Z"), model: MODEL_A, tokens: T({ input: 70, cacheRead: 60, output: 20 }) },
  ]);
});

test("codex calls: a snapshot whose cumulative total did not advance is not a call, whatever its last usage says", () => {
  const p = parseCodexRollout(
    rollout(
      ...TWO_CALLS,
      // a verbatim re-emit of the second snapshot
      snap("2026-03-01T10:01:00.000Z", [220, 100, 30, 10], [130, 60, 20, 6]),
      // the same cumulative total again after a compaction, with an empty last usage
      snap("2026-03-01T10:01:10.000Z", [220, 100, 30, 10], [0, 0, 0]),
      // and once more with a last usage no call produced
      snap("2026-03-01T10:01:20.000Z", [220, 100, 30, 10], [7, 0, 3]),
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 120, cacheRead: 100, output: 30 }) });
  assert.deepEqual(p.tokens, T({ input: 120, cacheRead: 100, output: 30 }));
  assert.equal(p.usageEvents!.length, 2);
  assert.equal(p.messageCount, 2, "three repeats add no call");
});

test("codex calls: each call is credited to the model in force when it was made", () => {
  const p = parseCodexRollout(
    rollout(
      ...TWO_CALLS,
      ctx("2026-03-01T10:02:00.000Z", MODEL_B),
      // call 3, model B: 140 input, none cached, 10 output
      snap("2026-03-01T10:02:20.000Z", [360, 100, 40], [140, 0, 10]),
    ),
  );
  assert.deepEqual(byModel(p), {
    [MODEL_A]: T({ input: 120, cacheRead: 100, output: 30 }),
    [MODEL_B]: T({ input: 140, output: 10 }),
  });
  assert.deepEqual(p.tokens, T({ input: 260, cacheRead: 100, output: 40 }));
});

test("codex calls: a counter reset drops no call, and tokens still equal the sum of the models", () => {
  const p = parseCodexRollout(
    rollout(
      ...TWO_CALLS,
      // the cumulative counter restarts: 35 input, 5 output
      snap("2026-03-01T10:03:00.000Z", [35, 0, 5], [35, 0, 5]),
      // 45 input, 5 output on the restarted counter
      snap("2026-03-01T10:03:30.000Z", [80, 0, 10], [45, 0, 5]),
    ),
  );
  // fresh input 50 + 70 + 35 + 45 = 200; cacheRead 100; output 10 + 20 + 5 + 5 = 40
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 200, cacheRead: 100, output: 40 }) });
  assert.deepEqual(p.tokens, T({ input: 200, cacheRead: 100, output: 40 }), "not the last snapshot (80 input, 10 output)");
  assert.equal(p.usageEvents!.length, 4, "the first call after the reset is kept");
  assert.equal(p.messageCount, 4);
});

test("codex calls: two cumulative counters interleaved in one rollout each keep their own calls", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-interleaved" }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      snap("2026-03-01T10:00:10.000Z", [90, 0, 10], [90, 0, 10]), //   chain one, total 100
      snap("2026-03-01T10:00:20.000Z", [185, 0, 15], [95, 0, 5]), //   chain one, total 200
      snap("2026-03-01T10:00:30.000Z", [95, 0, 15], [95, 0, 15]), //   chain two, total 110
      snap("2026-03-01T10:00:40.000Z", [275, 0, 25], [90, 0, 10]), //  chain one, total 300
      snap("2026-03-01T10:00:50.000Z", [195, 0, 20], [100, 0, 5]), //  chain two, total 215
    ),
  );
  // input 90 + 95 + 95 + 90 + 100 = 470; output 10 + 5 + 15 + 10 + 5 = 45
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 470, output: 45 }) });
  assert.deepEqual(p.tokens, T({ input: 470, output: 45 }));
  assert.equal(p.usageEvents!.length, 5, "a lower total that was not seen before is still a call");
});

// Two record lines, each followed by the snapshot that echoes it:
//   r1: 200 input, none cached, 20 output
//   r2: 230 input incl 200 cached, 10 output -> fresh 30, cacheRead 200
const RECORDS_WITH_ECHOES = [
  meta("2026-03-01T10:00:00.000Z", { id: "sess-records" }),
  ctx("2026-03-01T10:00:05.000Z", MODEL_A),
  rec("2026-03-01T10:00:10.000Z", "resp-1", [200, 0, 20]),
  snap("2026-03-01T10:00:11.000Z", [200, 0, 20], [200, 0, 20]),
  rec("2026-03-01T10:00:40.000Z", "resp-2", [230, 200, 10]),
  snap("2026-03-01T10:00:41.000Z", [430, 200, 30], [230, 200, 10]),
];

test("codex calls: a record and the snapshot that echoes it are one call, dated to the record", () => {
  const p = parseCodexRollout(rollout(...RECORDS_WITH_ECHOES));
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 230, cacheRead: 200, output: 30 }) });
  assert.deepEqual(p.tokens, T({ input: 230, cacheRead: 200, output: 30 }));
  assert.equal(p.messageCount, 2, "two calls, not four");
  assert.deepEqual(p.usageEvents, [
    { ts: Date.parse("2026-03-01T10:00:10.000Z"), model: MODEL_A, tokens: T({ input: 200, output: 20 }) },
    { ts: Date.parse("2026-03-01T10:00:40.000Z"), model: MODEL_A, tokens: T({ input: 30, cacheRead: 200, output: 10 }) },
  ]);
});

test("codex calls: a compaction call the snapshot stream never shows is credited once, from its record", () => {
  const p = parseCodexRollout(
    rollout(
      ...RECORDS_WITH_ECHOES,
      // r3 performs the compaction: 900 input incl 880 cached, 30 output
      rec("2026-03-01T10:05:00.000Z", "resp-3", [900, 880, 30]),
      // the compacted line repeats r3 inside itself; that copy is not another call
      compacted("2026-03-01T10:05:01.000Z", "resp-3", [900, 880, 30]),
      // the snapshot stream re-emits the old cumulative total with an empty last usage
      snap("2026-03-01T10:05:02.000Z", [430, 200, 30], [0, 0, 0]),
      // r4: 120 input incl 100 cached, 8 output; the counter advances by r4 only
      rec("2026-03-01T10:06:00.000Z", "resp-4", [120, 100, 8]),
      snap("2026-03-01T10:06:01.000Z", [550, 300, 38], [120, 100, 8]),
    ),
  );
  // fresh input 200 + 30 + 20 + 20 = 270; cacheRead 200 + 880 + 100 = 1180; output 20 + 10 + 30 + 8 = 68
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 270, cacheRead: 1180, output: 68 }) });
  assert.deepEqual(p.tokens, T({ input: 270, cacheRead: 1180, output: 68 }));
  assert.equal(p.messageCount, 4);
});

test("codex calls: a record's own model id wins over the turn context", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-record-model" }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      rec("2026-03-01T10:00:10.000Z", "resp-1", [100, 0, 10], { model: MODEL_B }),
      snap("2026-03-01T10:00:11.000Z", [100, 0, 10], [100, 0, 10]),
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_B]: T({ input: 100, output: 10 }) });
  assert.equal(p.usageEvents![0].model, MODEL_B);
});

test("codex calls: a record line repeated with the same response id is one call", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-dup-record" }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      rec("2026-03-01T10:00:10.000Z", "resp-1", [100, 0, 10]),
      rec("2026-03-01T10:00:10.500Z", "resp-1", [100, 0, 10]),
      snap("2026-03-01T10:00:11.000Z", [100, 0, 10], [100, 0, 10]),
    ),
  );
  assert.deepEqual(p.tokens, T({ input: 100, output: 10 }));
  assert.equal(p.messageCount, 1);
});

test("codex calls: a rollout that starts without records and gains them later counts every call once", () => {
  const p = parseCodexRollout(
    rollout(
      ...TWO_CALLS,
      // r1: 200 input, 20 output; its echo advances the counter from 250 to 470
      rec("2026-03-01T10:02:00.000Z", "resp-1", [200, 0, 20]),
      snap("2026-03-01T10:02:01.000Z", [420, 100, 50], [200, 0, 20]),
      // r2: 50 input, 5 output; counter 470 to 525
      rec("2026-03-01T10:03:00.000Z", "resp-2", [50, 0, 5]),
      snap("2026-03-01T10:03:01.000Z", [470, 100, 55], [50, 0, 5]),
    ),
  );
  // fresh input 120 + 200 + 50 = 370; cacheRead 100; output 30 + 20 + 5 = 55
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 370, cacheRead: 100, output: 55 }) });
  assert.deepEqual(p.tokens, T({ input: 370, cacheRead: 100, output: 55 }));
  assert.equal(p.messageCount, 4);
});

test("codex calls: usage with zero input and zero output is not a call, whatever its total says", () => {
  const empty = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 500 };
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-import" }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      JSON.stringify({
        timestamp: "2026-03-01T10:00:10.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: empty, last_token_usage: empty } },
      }),
    ),
  );
  assert.deepEqual(p.tokens, T({}));
  assert.deepEqual(p.models, []);
  assert.equal(p.messageCount, 0);
  assert.deepEqual(p.usageEvents, []);
});

// ---- Nothing inherited ------------------------------------------------------------------

test("codex forks: a fork's first snapshot carries the parent's lifetime; only the fork's own call is credited, to the fork's own model", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_CHILD, forked_from_id: ID_PARENT }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_B),
      // 30 s after the fork: the counter reads the parent's 1,000,000 plus this call (300 input, 50 output)
      snap("2026-03-01T10:00:30.000Z", [900_300, 700_000, 100_050], [300, 0, 50]),
      // second own call: 400 input incl 300 cached, 20 output
      snap("2026-03-01T10:01:00.000Z", [900_700, 700_300, 100_070], [400, 300, 20]),
    ),
  );
  // fresh input 300 + 100 = 400; cacheRead 300; output 50 + 20 = 70
  assert.deepEqual(byModel(p), { [MODEL_B]: T({ input: 400, cacheRead: 300, output: 70 }) });
  assert.deepEqual(p.tokens, T({ input: 400, cacheRead: 300, output: 70 }), "nothing near the inherited 1,000,000");
  assert.equal(p.messageCount, 2);
});

test("codex forks: a fork that copies no history starts at the parent's ordinal and credits only its own records", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_CHILD, ordinal: 50, forked_from_id: ID_PARENT }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      rec("2026-03-01T10:00:10.000Z", "resp-1", [200, 0, 20]),
      snap("2026-03-01T10:00:11.000Z", [900_200, 700_000, 100_020], [200, 0, 20]), // total 1,000,220
      rec("2026-03-01T10:00:40.000Z", "resp-2", [230, 200, 10]),
      snap("2026-03-01T10:00:41.000Z", [900_430, 700_200, 100_030], [230, 200, 10]), // total 1,000,460
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 230, cacheRead: 200, output: 30 }) });
  assert.deepEqual(p.tokens, T({ input: 230, cacheRead: 200, output: 30 }));
  assert.equal(p.messageCount, 2);
});

test("codex forks: a continuation's first snapshot restates where it started and is never credited on its own", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-continued", ordinal: 30 }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      // the state the rollout started from (total 5,000), emitted three times
      snap("2026-03-01T10:00:10.000Z", [4_700, 0, 300], [300, 0, 20]),
      snap("2026-03-01T10:00:12.000Z", [4_700, 0, 300], [300, 0, 20]),
      snap("2026-03-01T10:00:14.000Z", [4_700, 0, 300], [300, 0, 20]),
      // the rollout's one own call: 100 input, 5 output (total 5,105)
      rec("2026-03-01T10:01:00.000Z", "resp-1", [100, 0, 5]),
      snap("2026-03-01T10:01:01.000Z", [4_800, 0, 305], [100, 0, 5]),
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 100, output: 5 }) });
  assert.deepEqual(p.tokens, T({ input: 100, output: 5 }));
  assert.equal(p.messageCount, 1);
});

// ---- Nothing replayed -------------------------------------------------------------------

test("codex replay: with no parent named, token events stamped within a second of the rollout's creation are copied history", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-copied" }),
      ctx("2026-03-01T10:00:00.050Z", MODEL_A),
      snap("2026-03-01T10:00:00.100Z", [90, 0, 10], [90, 0, 10]),
      snap("2026-03-01T10:00:00.200Z", [185, 0, 15], [95, 0, 5]),
      snap("2026-03-01T10:00:00.300Z", [280, 0, 20], [95, 0, 5]),
      ctx("2026-03-01T10:00:03.000Z", MODEL_B),
      // four seconds in: the rollout's own first call, 100 input, 10 output
      snap("2026-03-01T10:00:04.000Z", [380, 0, 30], [100, 0, 10]),
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_B]: T({ input: 100, output: 10 }) }, "the copied calls are neither credited nor relabelled");
  assert.deepEqual(p.tokens, T({ input: 100, output: 10 }));
  assert.equal(p.messageCount, 1);
});

test("codex replay: a fork whose parent cannot be consulted credits nothing stamped at its creation instant", () => {
  const at = "2026-03-01T12:00:00.000Z";
  const p = parseCodexRollout(
    rollout(
      meta(at, { id: ID_CHILD, forked_from_id: ID_PARENT }),
      ctx(at, MODEL_A),
      snap(at, [90, 0, 10], [90, 0, 10]),
      snap(at, [230, 0, 20], [140, 0, 10]),
      snap(at, [370, 0, 30], [140, 0, 10]),
    ),
  );
  assert.deepEqual(p.tokens, T({}), "undercount rather than double count");
  assert.deepEqual(p.models, []);
  assert.equal(p.messageCount, 0);
  assert.deepEqual(p.usageEvents, []);
});

// ---- Snapshots without last_token_usage -------------------------------------------------

test("codex totals-only: tokens equal the sum of the model buckets across a counter reset", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-totals-reset" }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      totalsOnly("2026-03-01T10:00:10.000Z", [1000, 400, 200]), // fresh 600, cacheRead 400, output 200
      totalsOnly("2026-03-01T10:00:40.000Z", [5000, 3000, 900]), // +fresh 1400, +cacheRead 2600, +output 700
      totalsOnly("2026-03-01T10:01:10.000Z", [300, 0, 50]), // the counter restarts: a new baseline, no credit
      totalsOnly("2026-03-01T10:01:40.000Z", [800, 0, 120]), // +500 input, +70 output from the new baseline
    ),
  );
  // fresh input 600 + 1400 + 500 = 2500; cacheRead 3000; output 200 + 700 + 70 = 970
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 2500, cacheRead: 3000, output: 970 }) });
  assert.deepEqual(p.tokens, T({ input: 2500, cacheRead: 3000, output: 970 }), "not the last snapshot (800 input, 120 output)");
});

test("codex totals-only: a rollout that names a parent seeds its baseline from the first snapshot and credits nothing for it", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: ID_CHILD, forked_from_id: ID_PARENT }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      totalsOnly("2026-03-01T10:00:30.000Z", [900_000, 700_000, 100_000]), // the parent's 1,000,000
      totalsOnly("2026-03-01T10:01:00.000Z", [900_300, 700_000, 100_050]), // +300 input, +50 output
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 300, output: 50 }) });
  assert.deepEqual(p.tokens, T({ input: 300, output: 50 }));
});

test("codex totals-only: a rollout that continues an ordinal sequence credits nothing for its first snapshot", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-continued-legacy", ordinal: 12 }),
      ctx("2026-03-01T10:00:05.000Z", MODEL_A),
      totalsOnly("2026-03-01T10:00:30.000Z", [4_700, 0, 300]),
      totalsOnly("2026-03-01T10:01:00.000Z", [4_800, 0, 305]), // +100 input, +5 output
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 100, output: 5 }) });
  assert.deepEqual(p.tokens, T({ input: 100, output: 5 }));
});

// ---- Lines with no model call -----------------------------------------------------------

test("codex calls: usage before the first turn_context folds into the rollout's only real model", () => {
  const p = parseCodexRollout(
    rollout(
      meta("2026-03-01T10:00:00.000Z", { id: "sess-early" }),
      snap("2026-03-01T10:00:10.000Z", [90, 40, 10], [90, 40, 10]),
      ctx("2026-03-01T10:00:20.000Z", MODEL_A),
      snap("2026-03-01T10:00:40.000Z", [220, 100, 30], [130, 60, 20]),
    ),
  );
  assert.deepEqual(byModel(p), { [MODEL_A]: T({ input: 120, cacheRead: 100, output: 30 }) });
  assert.ok(p.usageEvents!.every((e) => e.model === MODEL_A));
});

test("codex activity: a settings line appended later credits nothing and does not extend the session's span", () => {
  const base = parseCodexRollout(rollout(...TWO_CALLS));
  const p = parseCodexRollout(rollout(...TWO_CALLS, settings("2026-03-09T08:00:00.000Z")));
  assert.deepEqual(p.tokens, T({ input: 120, cacheRead: 100, output: 30 }));
  assert.deepEqual(p.usageEvents, base.usageEvents);
  assert.equal(
    p.timestamps[p.timestamps.length - 1],
    Date.parse("2026-03-01T10:00:40.000Z"),
    "the last activity is still the last call, not the settings line eight days later",
  );
});
