/**
 * usage-core/contextWindows — THE canonical model-id -> input-context-window registry.
 *
 * CANONICAL SOURCE (P1, docs/product-audit-2026-07.md §5). Open (MIT), synced into
 * each consumer package's src/core/ by `node usage-core/sync.mjs`; the
 * coreParity tests fail on any drift. Edit HERE, sync, commit. Never edit a copy.
 *
 * `usage --cost` prices a model but has no notion of how much of that model's window
 * is actually in play; this module is that map, resolved with the SAME semantics
 * priceForModel uses (normalizeModelId, then longest-prefix match over families).
 *
 * PRECEDENCE, stated once: a vendor-STATED window for a session (e.g. Codex's own
 * reported model_context_window) ALWAYS beats this registry. This table is the
 * FALLBACK for when no such live number is available -- never the override. A caller
 * that already knows the real window from the vendor must use that, not this map.
 * (tracker's windowForSession implements that precedence, plus its inference tier —
 * consumer-side policy, deliberately NOT in this module.)
 *
 * VERIFY discipline: every value below is either (a) copied from a model's
 * max_input_tokens entry in the LiteLLM catalog (BerriAI/litellm, the same feed
 * source the closed service fetches at runtime and the PRICING table
 * already trusts for dollar rates), fetched 2026-07-17, or (b) typed from the
 * family's known/published window because the catalog has no exact entry for that id,
 * or because the catalog's entry conflicts with this module's own design (see THE
 * [1m] RULE note below) -- marked "VERIFY-family" per entry. Neither kind is confirmed
 * against the vendor's own pricing/docs page. Correctness against the vendor is NOT
 * claimed.
 *
 * THE [1m] RULE: Anthropic's 1M-context beta is a distinct, opt-in capability, not a
 * bigger family default -- it must be keyed off the literal "[1m]" routing suffix a
 * session id can carry, never baked into a family's base entry (see
 * contextWindowForModel step 2). The LiteLLM catalog itself bakes a flat
 * max_input_tokens: 1_000_000 into several native Claude family keys as of the
 * 2026-07-17 fetch (claude-opus-4-8, claude-opus-4-7, claude-opus-4-6,
 * claude-sonnet-4-6, claude-sonnet-5) -- this registry deliberately does NOT copy that
 * figure for those families' base entries. Every native Claude family below is kept at
 * its documented 200,000-token base window instead, and 1,000,000 is reserved
 * exclusively for ids carrying "[1m]". This is a considered divergence from the raw
 * catalog number (flagged per-entry below), not an oversight: tracker's
 * contextWindows.test.ts pins claude-opus-4-8's base window at 200_000 and its own
 * comments describe "the opus family's default window" as 200_000 generally, matching
 * Anthropic's documented base/non-beta context size.
 *
 * 2026-11-01 rebase: rows added or corrected that day cite their source per entry --
 * the vendor's own model page where it states a window, else the native models.dev
 * row (limit.context) read that day. The platform.claude.com pricing page now says
 * Claude 4.6+ "include the full 1M token context window at standard pricing"; the
 * Anthropic base rows are deliberately NOT changed here (THE [1m] RULE above, pinned by
 * tracker/test/contextWindows.test.ts) -- that is a ruling for the owner, recorded in
 * the rebase PR, not a silent edit.
 */
import { normalizeModelId } from "./pricing.js";

export const CONTEXT_WINDOWS: Record<string, number> = {
  // --- Native Anthropic families: base (non-"[1m]") window, kept at 200,000 across
  // the whole family -- see THE [1m] RULE above for why several of these disagree
  // with the LiteLLM catalog's raw max_input_tokens figure. ---

  // VERIFY-family: catalog lists max_input_tokens 1,000,000 for the plain
  // "claude-fable-5" key (2026-07-17 fetch); kept at the documented 200,000 base --
  // see THE [1m] RULE above.
  "claude-fable-5": 200_000,
  // Fable 5.1 / Mythos 5.1 (platform.claude.com pricing read 2026-08-29; models.dev and
  // LiteLLM both list 1,000,000): kept at the 200,000 family base per THE [1m] RULE
  // above -- 1,000,000 is reserved for ids carrying "[1m]". Explicit rows so the id
  // never falls through the suffix rule to a sibling's entry.
  "claude-fable-5-1": 200_000,
  "claude-mythos-5-1": 200_000,
  // Fable 5.2 / Mythos 5.2 (platform.claude.com models overview read 2026-11-10: "Context window
  // 1M tokens"; LiteLLM max_input_tokens 1,000,000): kept at the 200,000 family base per THE
  // [1m] RULE above -- the 1M-base ruling asked for in PR #293 is still open. Explicit rows so
  // the id never falls through the suffix rule to claude-fable-5's entry.
  "claude-fable-5-2": 200_000,
  "claude-mythos-5-2": 200_000,
  // VERIFY-family: absent from the LiteLLM catalog entirely (2026-07-17 fetch) -- no
  // vendor entry exists to check against. Typed from the family's known base window.
  "claude-mythos-5": 200_000,
  // Vendor-sourced 2026-08-14 (same platform.claude.com read as its price row):
  // Claude 4.6+ "include the full 1M token context window at standard pricing";
  // kept at the 200,000 family base for the SAME reason as claude-opus-4-8 below
  // (THE [1m] RULE above — the base window is what sessions actually run unless
  // the [1m] variant is explicitly engaged).
  // Opus 5.5 / Sonnet 5.5 (platform.claude.com read 2026-09-29; both aggregators list
  // 1,000,000): 200,000 family base per THE [1m] RULE above; explicit rows so the ids
  // never fall through the suffix rule to a sibling.
  // Opus 5.6 / Sonnet 5.6 (vendor models overview read 2026-12-22: 1M): same 200,000 family base
  // per THE [1m] RULE above; explicit rows so the ids never fall through to a sibling.
  "claude-opus-5-6": 200_000,
  "claude-sonnet-5-6": 200_000,
  "claude-opus-5-5": 200_000,
  "claude-sonnet-5-5": 200_000,
  "claude-opus-5": 200_000,
  // VERIFY-family: catalog lists max_input_tokens 1,000,000 for the plain
  // "claude-opus-4-8" key (2026-07-17 fetch); kept at 200,000 -- the value
  // tracker's contextWindows.test.ts pins directly. See THE [1m] RULE above.
  "claude-opus-4-8": 200_000,
  // VERIFY-family: catalog lists 1,000,000 for this key (2026-07-17 fetch); kept at
  // 200,000 for the same reason as claude-opus-4-8 above.
  "claude-opus-4-7": 200_000,
  // VERIFY-family: catalog lists 1,000,000 for this key (2026-07-17 fetch); kept at
  // 200,000 for the same reason as claude-opus-4-8 above.
  "claude-opus-4-6": 200_000,
  // Catalog-sourced: max_input_tokens 200,000 (2026-07-17 fetch) -- agrees with the
  // family base already, no divergence to flag.
  "claude-opus-4-5": 200_000,
  // VERIFY-family: catalog lists 1,000,000 for this key (2026-07-17 fetch); kept at
  // 200,000 for the same reason as claude-opus-4-8 above.
  "claude-sonnet-5": 200_000,
  // VERIFY-family: catalog lists 1,000,000 for this key (2026-07-17 fetch); kept at
  // 200,000 for the same reason as claude-opus-4-8 above.
  "claude-sonnet-4-6": 200_000,
  // Catalog-sourced: max_input_tokens 200,000 (2026-07-17 fetch) -- agrees with the
  // family base already, no divergence to flag.
  "claude-sonnet-4-5": 200_000,
  // Haiku 5.5 (platform.claude.com/docs/en/about-claude/models/overview, read
  // 2026-10-07: the model-comparison table lists "Context window: 1M tokens" for
  // Claude Haiku 5.5, same row as Fable 5.1/Opus 5.5/Sonnet 5.5): kept at the
  // 200,000 family base per THE [1m] RULE above -- 1,000,000 stays reserved for ids
  // carrying the literal "[1m]" suffix. Flag this one as a genuine divergence from
  // the vendor's stated window, not just the usual "[1m]"-opt-in framing: per
  // platform.claude.com/docs/en/about-claude/pricing (Long context pricing, read
  // 2026-10-07), "Claude Haiku 5.5 is priced by prompt length: a prompt of over
  // 100,000 tokens pays higher prices" -- i.e. its real window IS 1M, but pricing
  // inside that window is tiered at 100K (NOT modeled here; see pricing.ts's
  // claude-haiku-5-5 note for the two tiers' rates).
  "claude-haiku-5-5": 200_000,
  // Catalog-sourced: max_input_tokens 200,000 (2026-07-17 fetch) -- agrees with the
  // family base already, no divergence to flag.
  "claude-haiku-4-5": 200_000,

  // --- Non-Anthropic families: no "[1m]"-style suffix mechanism for these vendors,
  // so the catalog value (or best available family match) is used directly. ---

  // VERIFY-family: no exact "kimi-k2" key in the catalog (2026-07-17 fetch); the
  // current "-0905" / "-thinking" / "-k2.5" suffix variants agree at 262,144, used
  // as the family value.
  "kimi-k2": 262_144,
  // Moonshot K3 series (platform.kimi.ai model page read 2026-11-01: "1,048,576" context
  // for kimi-k3 / kimi-k3.1-pro; the pricing table there is JS-rendered and came back
  // empty, so the RATE rows stay VERIFY -- the window figure is from the model page).
  // kimi-k2.7-code / kimi-k2.6: models.dev moonshotai limit.context 262,144 (2026-11-01).
  "kimi-k3.1-pro": 1_048_576,
  "kimi-k3.1-pro-highspeed": 1_048_576,
  "kimi-k3": 1_048_576,
  "kimi-k2.7-code": 262_144,
  "kimi-k2.6": 262_144,
  // VERIFY-family: no exact "glm-4.6" key in the catalog (2026-07-17 fetch); the
  // "zai/glm-4.6" and "vercel_ai_gateway/zai/glm-4.6" entries agree at 200,000.
  "glm-4.6": 200_000,
  // Zhipu GLM 4.7 / 5.x: models.dev zai limit.context (2026-11-01 fetch). Explicit rows so
  // glm-5.3-flash / -flashx never fall through the prefix rule to a sibling, and so the
  // 5.1 / 5 / 4.7 rows (200,000 / 204,800) are not overstated by the 1M 5.2+ figure.
  "glm-5.3": 1_000_000,
  "glm-5.3-flash": 1_000_000,
  "glm-5.3-flashx": 1_000_000,
  "glm-5.4": 1_000_000, // models.dev zai limit.context, read 2026-12-07; LiteLLM has no row yet
  "glm-5.3-flashx-legal": 1_000_000, // models.dev zai limit.context, read 2026-12-07
  "glm-5.2": 1_000_000,
  "glm-5.1": 200_000,
  "glm-5": 204_800,
  "glm-4.7": 204_800,
  "glm-4.7-flashx": 200_000,
  // Catalog-sourced: max_input_tokens 272,000 (2026-07-17 fetch).
  "gpt-5": 272_000,
  // Catalog-sourced: max_input_tokens 1,050,000 (2026-07-17 fetch).
  // gpt-5.5: models.dev limit.context (2026-09-29 fetch) -- vendor page states only the
  // 272K short/long tier threshold. gpt-5-mini: catalog max_input_tokens 272,000.
  "gpt-5.5": 1_050_000,
  // gpt-5.5-cyber: no catalog entry anywhere (2026-09-30); typed from the gpt-5.5 family
  // window -- VERIFY-family.
  "gpt-5.5-cyber": 1_050_000,
  "gpt-5-mini": 272_000,
  "gpt-5.4": 1_050_000,
  // gpt-5.4-mini: developers.openai.com/api/docs/models/gpt-5.4-mini read 2026-11-01:
  // "Context window 400,000 total tokens; max output 128,000". This row carried
  // 1,050,000 (typed from the gpt-5.4 family on 2026-07-17) -- a 2.6x overstatement,
  // corrected 2026-11-01.
  "gpt-5.4-mini": 400_000,
  // gpt-5 generation rows added 2026-11-01 (priced that day from the vendor pricing page):
  // models.dev openai limit.context, 2026-11-01 fetch. Explicit so gpt-5.3-codex and
  // gpt-5-nano/-pro never fall through the prefix rule to the 272K "gpt-5" row.
  "gpt-5-nano": 400_000,
  "gpt-5-pro": 400_000,
  "gpt-5.1": 400_000,
  "gpt-5.2": 400_000,
  "gpt-5.3-codex": 400_000,
  "gpt-5.4-nano": 400_000,
  "gpt-5.4-pro": 1_050_000,
  "gpt-5.5-pro": 1_050_000,
  // gpt-5.6 family: models.dev limit.context 1,050,000 for all variants (2026-08-15
  // fetch; the vendor pricing page states only the 272K short/long tier threshold).
  "gpt-5.6": 1_050_000,
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  "gpt-5.6-cyber": 1_050_000,
  // gpt-6-astra: models.dev limit.context 1,050,000 (2026-09-10 fetch); LiteLLM's native
  // row says 922,000 while its bedrock/openrouter rows say 1,050,000 -- the vendor page
  // states no threshold. models.dev's figure used; the disagreement is recorded, not hidden.
  // gpt-6.1-sol: models.dev limit.context 1,050,000 (2026-09-29 fetch).
  "gpt-6.1-sol": 1_050_000,
  "gpt-6-astra": 1_050_000,
  // gpt-6-sol / gpt-6-luna: models.dev 1,050,000 (2026-09-29); LiteLLM 922,000 — same
  // recorded disagreement as astra, models.dev used.
  "gpt-6-sol": 1_050_000,
  "gpt-6-luna": 1_050_000,
  // gpt-6.1-terra: models.dev openai limit.context 1,050,000 (2026-11-01); LiteLLM 922,000
  // -- the same recorded disagreement as astra, models.dev used.
  "gpt-6.1-terra": 1_050_000,
  // gpt-6-astra-law: no catalog entry anywhere (2026-11-01); typed from the gpt-6-astra
  // family window -- VERIFY-family.
  "gpt-6-astra-law": 1_050_000,
  // 2026-12-07 rebase: models.dev openai limit.context 1,050,000 for all four (LiteLLM lists
  // max_input_tokens 922,000, input-only) -- same convention as gpt-6.1-terra above.
  "gpt-6.2-astra": 1_050_000,
  "gpt-6.2-sol": 1_050_000,
  "gpt-6.2-astra-healthcare": 1_050_000,
  "gpt-6-astra-healthcare": 1_050_000,
  "gpt-6.2-sol-healthcare": 1_050_000,
  "gpt-6.1-sol-healthcare": 1_050_000,
  // gpt-6.2-astra-law: no models.dev row (2026-12-07); LiteLLM max_input_tokens 922,000 like its
  // siblings -> typed from the gpt-6.2-astra family window, the gpt-6-astra-law precedent.
  "gpt-6.2-astra-law": 1_050_000,
  // 2026-12-22 rebase. gpt-6.3-astra: vendor model page "1,050,000 context window"; the three
  // healthcare ids: models.dev limit.context 1,050,000.
  "gpt-6.3-astra": 1_050_000,
  "gpt-6.3-astra-healthcare": 1_050_000,
  "gpt-6.1-terra-healthcare": 1_050_000,
  "gpt-6-luna-healthcare": 1_050_000,
  // No models.dev row (2026-12-22); LiteLLM max_input_tokens 922,000 like their siblings ->
  // typed from the family window, the gpt-6.2-astra-law precedent.
  "gpt-6.3-astra-law": 1_050_000,
  "gpt-6.2-cyber": 1_050_000,
  "gpt-6-cyber": 1_050_000,
  // gpt-6-rosalind: LiteLLM max_input_tokens 922,000 (2026-11-01); absent from models.dev
  // (trusted-access model). The only catalog figure available, used as-is.
  "gpt-6-rosalind": 922_000,
  // VERIFY-family: no exact "gemini-3-flash" key in the catalog (2026-07-17 fetch);
  // the "gemini-3-flash-preview" chat variant (1,048,576) is used as the family value.
  // Gemini 3.x flash family: models.dev limit.context 1,048,576 for every row (2026-09-29).
  "gemini-3.8-flash": 1_048_576,
  "gemini-3.7-flash": 1_048_576,
  "gemini-3.6-flash": 1_048_576,
  "gemini-flash-latest": 1_048_576,
  "gemini-3.5-flash": 1_048_576,
  "gemini-3.5-flash-lite": 1_048_576,
  "gemini-flash-lite-latest": 1_048_576,
  "gemini-3-flash": 1_048_576,
  // VERIFY-family: no exact "gemini-3-pro" key in the catalog (2026-07-17 fetch); the
  // "gemini-3-pro-preview" CHAT variant (1,048,576) is used -- NOT the separate
  // "-image" / "-image-preview" image-generation variants, which the catalog lists
  // at a much smaller 65,536.
  "gemini-3-pro": 1_048_576,
  // Rows added 2026-11-01 (priced that day from ai.google.dev/gemini-api/docs/pricing):
  // models.dev google limit.context 1,048,576 for every one of them (2026-11-01 fetch).
  // gemini-3-flash-preview / gemini-3.1-pro-preview are the vendor's own ids (D1 ruling:
  // a -preview id never borrows a family row, so each gets its own entry).
  "gemini-4-argon": 1_048_576,
  "gemini-4-neon": 1_048_576, // models.dev google row + LiteLLM gemini/gemini-4-neon, read 2026-12-07
  "gemini-4-hydrogen": 1_048_576, // models.dev google row + LiteLLM gemini/gemini-4-hydrogen, read 2026-12-07
  "gemini-4-carbon": 1_048_576, // models.dev google row + LiteLLM gemini/gemini-4-carbon, read 2026-11-10
  // The effort-suffixed ids Antigravity CLI records: the base model's window (the suffix is
  // read as an effort level, see their pricing rows). Explicit so a priced id has its own entry.
  "gemini-4-carbon-high": 1_048_576,
  "gemini-helium": 1_048_576, // models.dev google row + LiteLLM gemini/gemini-helium, read 2026-12-22
  "gemini-4-neon-high": 1_048_576,
  "gemini-3.1-pro-preview": 1_048_576,
  "gemini-3.1-flash-lite": 1_048_576,
  "gemini-3-flash-preview": 1_048_576,
  "gemini-2.5-pro": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.5-flash-lite": 1_048_576,

  // --- xAI Grok CLI families (priced since P1; a priced id must have a window --
  // tracker/test/contextWindows.test.ts enforces that invariant). ---

  // Vendor-sourced: docs.x.ai models page lists grok-4.6 context 500k (2026-08-12
  // fetch, same read that sourced its price row). Same one-window-tiered-pricing
  // shape as grok-4.5: >=200K prompts bill higher, which this registry does not model.
  // Vendor-sourced: docs.x.ai models page lists grok-4.7 context 500k (2026-09-29 fetch).
  "grok-4.7": 500_000,
  "grok-4.6": 500_000,
  // Catalog-sourced: "xai/grok-4.5" max_input_tokens 500,000 (2026-08-07 fetch).
  // Consistent with the rate note's ">200K long-context tier": one 500K window with
  // tiered pricing above 200K, which this registry does not model.
  "grok-4.5": 500_000,
  // Catalog-sourced: "xai/grok-4.3" max_input_tokens 1,000,000 (2026-08-07 fetch).
  "grok-4.3": 1_000_000,
  // Vendor-sourced: docs.x.ai models page lists the grok-4.20-0309 trio at "1M" context
  // (2026-11-01 read, same page as their price rows); models.dev xai says 1,000,000.
  "grok-4.20-0309-reasoning": 1_000_000,
  "grok-4.20-0309-non-reasoning": 1_000_000,
  "grok-4.20-multi-agent-0309": 1_000_000,
  // VERIFY-family: no "grok-build" key in the catalog (2026-08-07 fetch). xAI's own
  // registry aliases it as grok-code-fast-1 (docs.x.ai 2026-07-10, see the pricing
  // table's note), whose catalog window is 256,000 -- used as the family value.
  "grok-build-0.1": 256_000,
  // Catalog-sourced: "xai/grok-code-fast" max_input_tokens 256,000 (2026-08-07 fetch).
  "grok-code-fast": 256_000,
};

/** Longest CONTEXT_WINDOWS key `id` starts with, or null. Own copy of resolveBase's
 * "longest, not first-match" semantics (not the shared function in ./pricing, because
 * this one closes over CONTEXT_WINDOWS instead of the rate table). */
function resolveContextBase(id: string): string | null {
  if (CONTEXT_WINDOWS[id] !== undefined) return id;
  let best: string | null = null;
  for (const key of Object.keys(CONTEXT_WINDOWS)) {
    if (id.startsWith(key) && (best === null || key.length > best.length)) best = key;
  }
  return best;
}

/** The literal routing suffix Anthropic's 1M-context beta is keyed off. Checked
 * BEFORE normalization/resolution so a suffixed id can never fall through to its
 * base family's (smaller) default -- see THE [1m] RULE in the module header. */
const ONE_MILLION_SUFFIX = "[1m]";

/**
 * Resolve a model id to its input-context window in tokens, or null when unknown --
 * never a guess. Resolution order:
 *   1. non-string or empty id -> null.
 *   2. id contains the literal "[1m]" suffix -> 1,000,000 (beats every family
 *      default, including the id's own base family's window).
 *   3. normalizeModelId (from ./pricing, reused verbatim -- OpenRouter route
 *      prefixes and vendor/model segments).
 *   4. longest-prefix match against CONTEXT_WINDOWS (mirrors resolveBase).
 *   5. null.
 */
export function contextWindowForModel(modelId: string): number | null {
  if (typeof modelId !== "string" || modelId.length === 0) return null;
  if (modelId.includes(ONE_MILLION_SUFFIX)) return 1_000_000;
  const base = resolveContextBase(normalizeModelId(modelId));
  return base ? CONTEXT_WINDOWS[base] : null;
}
