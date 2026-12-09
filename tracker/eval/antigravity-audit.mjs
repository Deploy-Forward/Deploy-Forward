#!/usr/bin/env node
/**
 * antigravity-audit: the release gate for the Antigravity CLI adapter. Runs the REAL
 * store on this machine through the exact production scan (scanAntigravityCorpus) and
 * prints the numbers a human needs to reconcile against the tool's own usage view. The
 * line shape was derived from a single store (antigravity.ts header); this script is how
 * a maintainer checks it against another one. Committed-but-unreconciled means
 * disk-derived on one machine, not published.
 *
 * PRIVACY: the store holds private conversations. This script prints ONLY counts, numeric
 * token sums, model id strings, UTC dates and the two transcript file names. It never
 * prints a line, a prompt, a path inside the store, or a conversation id. Conversations
 * are numbered in folder-name order; pass --ids to print each folder name beside its
 * number when you need to match one against the tool's own listing.
 *
 * Checked mechanically:
 *   - fingerprint: the tree must pass isOfficialAntigravityCli, or the audit stops
 *     (exit 2). If a real install fails the structural fingerprint, that IS a finding;
 *   - one file per conversation: no two chosen files share a folder, and no chosen file
 *     sits under logs/chunks/ (exit 1);
 *   - models identity: per conversation, the sum of the models[] buckets equals the
 *     session totals exactly (exit 1);
 *   - cache-exclusive input: no negative counter, and cacheCreation is 0 everywhere
 *     because the log carries no cache-write counter (exit 1);
 *   - day slices: where a conversation spans UTC days, its slices sum exactly to its
 *     totals (exit 1);
 *   - drift: unknown / candidate planner-response counts and the isDriftSuspected
 *     verdict, the same rule `status` uses.
 * Left to the human (printed, never auto-passed): the per-conversation totals to compare
 * against the tool's own usage view, and which model ids have no pricing row.
 *
 * Run where the store lives: cd tracker && npm run eval:antigravity
 *   (DF_ANTIGRAVITY_HOME overrides the default <Gemini home>/antigravity-cli)
 * Exit: 0 = fingerprint ok and every identity holds; 1 = a violation or a scan failure;
 *       2 = no Antigravity store found.
 *
 * The state passed to the scan is SYNTHETIC (throwaway key, default gap): this audit
 * runs unpaired and never reads or touches the user's real tracker state.
 */
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { register } from "tsx/esm/api";

register(); // lets this .mjs import the tracker's TypeScript sources directly

const { scanAntigravityCorpus, isOfficialAntigravityCli, antigravitySessionFiles, antigravityHome } = await import(
  new URL("../src/antigravity.ts", import.meta.url).href
);
const { isDriftSuspected } = await import(new URL("../src/providers.ts", import.meta.url).href);
const { priceForModel } = await import(new URL("../src/core/pricing.ts", import.meta.url).href);

const showIds = process.argv.includes("--ids");
const home = antigravityHome();
if (!isOfficialAntigravityCli(home)) {
  console.error("No Antigravity CLI store found (set DF_ANTIGRAVITY_HOME to point at one).");
  console.error(
    "The fingerprint is structural (a brain/<uuid>/.system_generated/logs transcript whose first line has a numeric step_index and string type and created_at). If a real install fails it, that IS a finding: report it.",
  );
  process.exit(2);
}

const state = {
  apiBase: "unused://",
  deviceToken: null,
  uid: null,
  handle: null,
  repoHmacKey: randomBytes(32).toString("hex"),
  cursors: {},
  threadDigests: {},
  orgStamp: "none",
  parserEpoch: 0,
  lastSyncAt: 0,
  gapMs: 5 * 60 * 1000,
};

const fmt = (n) => n.toLocaleString("en-US");
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
const add = (into, t) => {
  into.input += t.input;
  into.output += t.output;
  into.cacheRead += t.cacheRead;
  into.cacheCreation += t.cacheCreation;
};
const same = (a, b) =>
  a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheCreation === b.cacheCreation;

const files = antigravitySessionFiles(home);
const ordinal = new Map(files.map((f, i) => [f.uuid, i + 1]));
const byName = new Map();
for (const f of files) byName.set(basename(f.path), (byName.get(basename(f.path)) ?? 0) + 1);
const duplicateFolders = files.length - new Set(files.map((f) => f.uuid)).size;
const chunkFiles = files.filter((f) => /[\\/]chunks[\\/]/.test(f.path)).length;

const scan = scanAntigravityCorpus(state, home);
const sessions = scan.sessions ?? [];

console.log("antigravity-audit");
console.log(
  `conversation folders with a transcript: ${files.length} (transcript_full.jsonl ${byName.get("transcript_full.jsonl") ?? 0} / transcript.jsonl ${byName.get("transcript.jsonl") ?? 0})`,
);
console.log(
  `sessions: ${sessions.length} | candidate planner responses: ${fmt(scan.totalLines)} | unknown: ${fmt(scan.unknownLines)} | unreadable files: ${scan.readFailures.length}`,
);
const drift = isDriftSuspected({ unknownLines: scan.unknownLines, totalLines: scan.totalLines });
console.log(
  `drift verdict: ${drift ? "SUSPECTED: planner responses stopped carrying numeric input_tokens / output_tokens, a step_index or a parseable created_at. Compare a transcript's field names against antigravity.ts" : "quiet"}`,
);
console.log("");

let modelsIdentityViolations = 0;
let counterViolations = 0;
let daySliceViolations = 0;
let unknownModelSessions = 0;
const grand = zero();
const modelTotals = new Map();

for (const s of sessions) {
  const total = s.tokens;
  add(grand, total);

  const mSum = zero();
  for (const m of s.models ?? []) {
    add(mSum, m);
    const acc = modelTotals.get(m.id) ?? zero();
    add(acc, m);
    modelTotals.set(m.id, acc);
  }
  const modelsConserved = same(mSum, total);
  if (!modelsConserved) modelsIdentityViolations++;

  const countersOk =
    total.input >= 0 &&
    total.output >= 0 &&
    total.cacheRead >= 0 &&
    total.cacheCreation === 0 &&
    (s.models ?? []).every((m) => m.input >= 0 && m.output >= 0 && m.cacheRead >= 0 && m.cacheCreation === 0);
  if (!countersOk) counterViolations++;

  let daysOk = true;
  if (s.days) {
    const dSum = zero();
    let active = 0;
    let idle = 0;
    for (const d of s.days) {
      add(dSum, d.tokens);
      active += d.activeMs;
      idle += d.idleMs;
    }
    daysOk = same(dSum, total) && active === s.activeMs && idle === s.idleMs;
  }
  if (!daysOk) daySliceViolations++;

  if ((s.models ?? []).some((m) => m.id === "unknown") || s.model === "unknown") unknownModelSessions++;

  const flags = [
    modelsConserved ? "" : "  !! MODELS IDENTITY VIOLATION",
    countersOk ? "" : "  !! COUNTER VIOLATION",
    daysOk ? "" : "  !! DAY SLICE VIOLATION",
  ].join("");
  const label = showIds ? `${ordinal.get(s.toolSessionId)} (${s.toolSessionId})` : `${ordinal.get(s.toolSessionId)}`;
  console.log(`conversation ${label}${flags}`);
  console.log(
    `  tokens  in ${fmt(total.input)} | cacheRead ${fmt(total.cacheRead)} | out ${fmt(total.output)} | cacheWrite ${fmt(total.cacheCreation)} | thinking ${fmt(s.thinkingTokens ?? 0)}`,
  );
  for (const m of s.models ?? []) {
    console.log(`  model   ${m.id}: in ${fmt(m.input)} | cacheRead ${fmt(m.cacheRead)} | out ${fmt(m.output)}`);
  }
  console.log(
    `  dates   ${day(s.startedAt)} to ${day(s.endedAt)} | day slices ${s.days ? s.days.length : 1} | turns ${fmt(s.turns)} | planner steps ${fmt(s.messageCount)}`,
  );
  console.log("");
}

console.log(
  `corpus total: in ${fmt(grand.input)} | cacheRead ${fmt(grand.cacheRead)} | out ${fmt(grand.output)} | cacheWrite ${fmt(grand.cacheCreation)}`,
);
for (const [id, t] of [...modelTotals.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const priced = priceForModel(id) ? "priced" : "UNPRICED";
  console.log(`model total ${id} (${priced}): in ${fmt(t.input)} | cacheRead ${fmt(t.cacheRead)} | out ${fmt(t.output)}`);
}
console.log(`sessions with an "unknown" model bucket: ${unknownModelSessions}`);
console.log("");
console.log("Compare the per-conversation totals above against the tool's own usage view.");
console.log("A conversation that is still running will have grown since this ran. Any other delta is a finding: record it before the adapter publishes.");

const structural = duplicateFolders + chunkFiles;
if (structural > 0 || modelsIdentityViolations > 0 || counterViolations > 0 || daySliceViolations > 0 || scan.readFailures.length > 0) {
  console.error(
    `\n${structural} file-choice + ${modelsIdentityViolations} models-identity + ${counterViolations} counter + ${daySliceViolations} day-slice violation(s), ${scan.readFailures.length} unreadable file(s). Exit 1.`,
  );
  process.exit(1);
}
