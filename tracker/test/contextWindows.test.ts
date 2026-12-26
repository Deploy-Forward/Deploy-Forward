/**
 * CONTEXT WINDOW REGISTRY — behavioral pins for tracker/src/contextWindows.ts.
 *
 * FAILING BY DESIGN (lane T0): tracker/src/contextWindows.ts does not exist yet. This
 * file pins the CONTRACT the implementation must satisfy — a separate agent builds the
 * module to make these green. Do not add src/contextWindows.ts here.
 *
 * WHY THIS MODULE: `usage --cost` prices a model but has no notion of how much of that
 * model's window is actually in play (the context-capacity feature, lane T0's slice of
 * it). Nothing today maps a model id to an input-context window in tokens. This module
 * is that map, resolved with the SAME semantics priceForModel already uses in
 * src/usageView.ts (normalizeModelId, then longest-prefix match over model families) —
 * see PRICES/resolveBase/normalizeModelId/priceForModel there, ~lines 305-379.
 *
 * ONE semantic pricing does NOT have: a routing suffix can carry window info on its own.
 * "claude-opus-4-8[1m]" must resolve to 1_000_000 even though the opus family's default
 * window is 200_000 — Anthropic's 1M-context beta is a distinct capability from the base
 * model, keyed off the literal "[1m]" suffix, not a separate table entry per family.
 *
 * Every VERIFY-tagged number below is copied from a model's context-window claim as
 * currently believed, UNCONFIRMED against the vendor's own page — same labeling
 * discipline test/coreParity.test.ts and usage-core/src/pricing.ts already apply to
 * dollar rates. Agreement between the CLI and the server is guaranteed by
 * test/coreParity.test.ts; correctness against the vendor is not claimed by
 * either. Run: npx tsx --test test/contextWindows.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTEXT_WINDOWS, contextWindowForModel } from "../src/contextWindows.ts";
import { PRICES } from "../src/usageView.ts";

// ---- Behavioral pins ---------------------------------------------------------------------

test("claude-opus-4-8 resolves to its published 200K window", () => {
  // VERIFY: vendor-stated 200,000-token window, unconfirmed against anthropic.com/pricing —
  // same labeling discipline as the pricing VERIFY notes.
  assert.equal(contextWindowForModel("claude-opus-4-8"), 200_000);
});

test("the [1m] routing suffix overrides the family default to 1,000,000 regardless of base", () => {
  // Opus's own family default is 200_000 (see above); the [1m] suffix is a DISTINCT
  // capability (Anthropic's 1M-context beta), not a family, so it must win over
  // whatever the base family resolves to.
  assert.equal(contextWindowForModel("claude-opus-4-8[1m]"), 1_000_000);
  assert.notEqual(
    contextWindowForModel("claude-opus-4-8[1m]"),
    contextWindowForModel("claude-opus-4-8"),
    "the [1m] suffix must change the resolved window, not fall through to the family default",
  );
});

test("an OpenRouter-routed id resolves to the same window as the bare model id", () => {
  const routed = contextWindowForModel("openrouter/anthropic/claude-sonnet-5");
  const bare = contextWindowForModel("claude-sonnet-5");
  assert.equal(routed, bare);
  assert.ok(typeof bare === "number" && bare > 0, "claude-sonnet-5 must resolve to a positive window");
});

test("unknown and empty ids resolve to null -- never a guessed window", () => {
  assert.equal(contextWindowForModel("totally-unknown-model"), null);
  assert.equal(contextWindowForModel(""), null);
});

test("longest-prefix resolution: a suffixed id resolves via its longest matching family, never a shorter one", () => {
  // Mirrors resolveBase's "longest, not first-match" contract in usageView.ts verbatim:
  // "claude-sonnet-5-something" must resolve through the "claude-sonnet-5" family (the
  // longest prefix that matches), landing on the SAME window as the bare family id --
  // never a shorter, more generic prefix that happens to also match.
  assert.equal(contextWindowForModel("claude-sonnet-5-something"), contextWindowForModel("claude-sonnet-5"));
});

// ---- Table-shape invariants ---------------------------------------------------------------

test("every value in CONTEXT_WINDOWS is a positive integer", () => {
  for (const [family, window] of Object.entries(CONTEXT_WINDOWS)) {
    assert.ok(Number.isInteger(window), `${family}: window ${window} is not an integer`);
    assert.ok(window > 0, `${family}: window ${window} is not positive`);
  }
});

// 2026-11-01 rebase pins. Expected values come from the vendor's own model page where one
// states a window, else from the native models.dev row read that day — never from the
// registry itself.
test("2026-11-01 rebase: new ids have windows and gpt-5.4-mini's wrong window is corrected", () => {
  // developers.openai.com/api/docs/models/gpt-5.4-mini (read 2026-11-01): "Context window
  // 400,000 total tokens; max output 128,000". The registry carried 1,050,000 (a
  // gpt-5.4-family copy) — a 2.6x overstatement of the window.
  assert.equal(contextWindowForModel("gpt-5.4-mini"), 400_000);
  assert.equal(contextWindowForModel("gpt-6.1-terra"), 1_050_000); // models.dev openai, 2026-11-01
  assert.equal(contextWindowForModel("gemini-4-argon"), 1_048_576); // models.dev google, 2026-11-01
  assert.equal(contextWindowForModel("kimi-k3.1-pro"), 1_048_576); // platform.kimi.ai 2026-11-01: K3 series 1,048,576
  assert.equal(contextWindowForModel("glm-5.3"), 1_000_000); // models.dev zai, 2026-11-01
  assert.equal(contextWindowForModel("gpt-5.3-codex"), 400_000); // models.dev openai, 2026-11-01
});

test("2026-11-10 rebase: Claude Fable 5.2 / Mythos 5.2 and Gemini 4 Carbon resolve; the Claude rows keep the family base", () => {
  // platform.claude.com/docs/en/models/overview (read 2026-11-10): Claude Fable 5.2 "Context
  // window 1M tokens", API id claude-fable-5-2. Held at the 200,000 family base per THE [1m]
  // RULE (the 1M-base ruling asked for in PR #293 is still open), and explicit so the id never
  // falls through the suffix rule to claude-fable-5's row.
  assert.equal(contextWindowForModel("claude-fable-5-2"), 200_000);
  assert.equal(contextWindowForModel("claude-mythos-5-2"), 200_000);
  assert.equal(contextWindowForModel("claude-fable-5-2[1m]"), 1_000_000);
  // models.dev google row and LiteLLM "gemini/gemini-4-carbon" both 1,048,576 (read 2026-11-10).
  assert.equal(contextWindowForModel("gemini-4-carbon"), 1_048_576);
});

test("2026-12-07 rebase: the eight new ids resolve to their own catalog windows", () => {
  // models.dev openai limit.context 1,050,000 for all four (read 2026-12-07); LiteLLM lists
  // max_input_tokens 922,000 (input-only) -- same convention as gpt-6.1-terra above.
  // gpt-6.2-astra-law has no models.dev row; LiteLLM lists the same 922,000 input as its siblings.
  for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-astra-healthcare", "gpt-6-astra-healthcare", "gpt-6.2-sol-healthcare", "gpt-6.1-sol-healthcare", "gpt-6.2-astra-law"]) {
    assert.equal(contextWindowForModel(id), 1_050_000, id);
  }
  // models.dev google row and LiteLLM gemini/ rows both 1,048,576 (read 2026-12-07).
  assert.equal(contextWindowForModel("gemini-4-neon"), 1_048_576);
  assert.equal(contextWindowForModel("gemini-4-hydrogen"), 1_048_576);
  // The effort-suffixed ids Antigravity CLI records carry their base model's window.
  assert.equal(CONTEXT_WINDOWS["gemini-4-carbon-high"], 1_048_576);
  assert.equal(CONTEXT_WINDOWS["gemini-4-neon-high"], 1_048_576);
  assert.equal(contextWindowForModel("gemini-4-carbon-high"), 1_048_576);
  assert.equal(contextWindowForModel("gemini-4-neon-high"), 1_048_576);
  // models.dev zai limit.context 1,000,000 (read 2026-12-07); LiteLLM has no row yet.
  assert.equal(contextWindowForModel("glm-5.4"), 1_000_000);
  assert.equal(contextWindowForModel("glm-5.3-flashx-legal"), 1_000_000);
});

test("2026-12-22 rebase: the ten new ids carry their own window entries", () => {
  // Claude: the 200,000 family base (THE [1m] RULE in contextWindows.ts), not the page's 1M.
  assert.equal(CONTEXT_WINDOWS["claude-opus-5-6"], 200_000);
  assert.equal(CONTEXT_WINDOWS["claude-sonnet-5-6"], 200_000);
  // gpt-6.3-astra: vendor model page "1,050,000 context window" (read 2026-12-22). models.dev lists
  // the same for the three healthcare ids; the law and cyber ids are typed from the family window.
  for (const id of ["gpt-6.3-astra", "gpt-6.3-astra-healthcare", "gpt-6.3-astra-law", "gpt-6.1-terra-healthcare", "gpt-6-luna-healthcare", "gpt-6.2-cyber", "gpt-6-cyber"]) {
    assert.equal(CONTEXT_WINDOWS[id], 1_050_000, id);
  }
  // models.dev google and LiteLLM gemini/ rows both 1,048,576 (read 2026-12-22).
  assert.equal(CONTEXT_WINDOWS["gemini-helium"], 1_048_576);
});

test("every model id the CLI prices (PRICES) also has a resolvable context window", () => {
  // The surface that prices a model must also know its window -- a model that shows up
  // in `usage --cost` but silently has no window would be the context-capacity analog
  // of the pricing bug the old pricingSync guard existed to catch: real coverage quietly missing
  // from one surface while another has it.
  for (const id of Object.keys(PRICES)) {
    assert.notEqual(contextWindowForModel(id), null, `${id}: priced by the CLI but has NO resolvable context window`);
  }
});
