/**
 * Codex CLI rollout parser.
 *
 * Reads ~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl (and the compressed
 * rollout-*.jsonl.zst Codex leaves behind for cold threads) and extracts, per rollout: token
 * usage and line timestamps (for the active/idle estimate) -- the same metadata-only contract
 * as the Claude Code parser. It reads ONLY usage numbers, model ids, ids and timestamps;
 * never message content, reasoning, or tool inputs.
 *
 * THE UNIT IS THE MODEL CALL. Every call made in a rollout is credited exactly once, to the
 * model that served it, at its own line's timestamp. Three line types carry usage:
 *   - event_msg{type:"token_count"}: payload.info.{total_token_usage, last_token_usage}.
 *     total_token_usage is the thread's CUMULATIVE counter; last_token_usage is the size of
 *     the most recent call. Snapshots are re-emitted often, so a snapshot is a new call only
 *     when its cumulative total has not been seen in this rollout before -- and then it
 *     credits last_token_usage, never a difference from zero. (A lower total can still be a
 *     new call: a counter reset, or a second counter interleaved in the same file.)
 *   - token_usage_record (top level): payload.{response_id, model?, usage}. One line per
 *     model response on Codex builds that write it, including compaction calls the snapshot
 *     stream never shows. The snapshot that follows with an identical last_token_usage is
 *     that record's echo, not another call.
 *   - compacted: carries a nested copy of a record; never read.
 * Each usage object is { input_tokens, cached_input_tokens, output_tokens,
 * reasoning_output_tokens, total_tokens }: input_tokens is INCLUSIVE of cached_input_tokens
 * and output_tokens is inclusive of reasoning. TokenCounts.input is the FRESH part.
 *
 * What is never credited:
 *   - A total the rollout STARTS from. A fork's counter begins at its parent's lifetime
 *     total, and a rollout that continues an earlier ordinal sequence restates that state in
 *     its first snapshot.
 *   - History COPIED from another rollout. Older forks begin with a copy of the parent's
 *     lines, re-stamped within a second of the fork's own session_meta line. A token event
 *     inside that creation window is inherited when the parent rollout holds the same event;
 *     when the parent cannot be read, every event inside the window is treated as inherited
 *     (an undercount, never a double count).
 *   - Usage with zero input and zero output, whatever its total says.
 * Session `tokens` is the sum of the per-model buckets; nothing is read from the last
 * snapshot.
 *
 * Snapshots WITHOUT last_token_usage (no real rollout seen has one, but a build could omit
 * it) fall back to consecutive total_token_usage differences behind the watermark guard in
 * codexDelta(): a total that dips within 98% of the watermark is a stale out-of-order
 * re-emit and is ignored; a deeper regression is a reset that re-bases with zero credit.
 *
 * Defensive by design: an unrecognized/garbage line is skipped, never fatal.
 *
 * session_meta also carries `payload.cwd` (the session's working directory) on Codex
 * versions that emit it -- captured verbatim as `out.cwd` for LOCAL project attribution
 * only (`usage --by-project`); never uploaded (toIngest() in sync.ts doesn't carry it).
 *
 * Context occupancy (SessionContext, also LOCAL-ONLY): each `token_count` event's `info`
 * fields `last_token_usage` and `model_context_window` are read independently of the
 * crediting above. `last_token_usage.input_tokens` is taken RAW -- deliberately NOT netted
 * against `cached_input_tokens` the way `tokens.input` is: it is the full prompt as actually
 * fed to the model. Only the FINAL token_count event's own info wins (never summed/maxed);
 * an event with no `last_token_usage` yields no context, even if an earlier event had one.
 */
import { closeSync, createReadStream, fstatSync, openSync, readSync, statSync } from "node:fs";
import zlib from "node:zlib";
import { addTokens, creditModel, foldModelBuckets, n, ZERO, type ParsedTranscript } from "./jsonl.js";
import type { TokenCounts } from "./types.js";

/**
 * Watermark guard for CUMULATIVE token_count snapshots (mirrors tokscale codex.rs:182-188).
 * Pure — exported for tests.
 *   - snapshotTotal >= prevWatermark: normal forward progress -> delta = the increment,
 *     watermark advances to snapshotTotal (an equal re-emit diffs to zero and holds).
 *   - prevWatermark*0.98 <= snapshotTotal < prevWatermark: STALE out-of-order snapshot ->
 *     delta = 0, watermark HELD at prevWatermark (never reset by a transient dip).
 *   - snapshotTotal < prevWatermark*0.98: genuine reset / new-rollout baseline ->
 *     delta = 0, watermark adopts snapshotTotal.
 */
export function codexDelta(
  prevWatermark: number,
  snapshotTotal: number,
): { delta: number; watermark: number } {
  if (snapshotTotal >= prevWatermark) {
    return { delta: snapshotTotal - prevWatermark, watermark: snapshotTotal };
  }
  if (snapshotTotal >= prevWatermark * 0.98) {
    return { delta: 0, watermark: prevWatermark };
  }
  return { delta: 0, watermark: snapshotTotal };
}

/** What one rollout parsed to, plus the facts the file-level callers need. */
export interface CodexParsed extends ParsedTranscript {
  /** token_count snapshots and token_usage_record lines seen, credited or not. A rollout
   * with none produces no session; one with some but no credited call is a zeroed record. */
  tokenEvents: number;
  /** session_meta.payload.forked_from_id, when the rollout names the thread it forked from. */
  parentId: string | null;
  /** True when a token event inside the creation window was treated as inherited without
   * the parent's keys to check it against -- the one case where reading the parent rollout
   * can change the result. */
  parentWanted: boolean;
}

/** Keys of the token events one rollout holds (see codexEventKeys). */
export type CodexKeys = ReadonlySet<string>;

/** A token event sits inside the creation window when it is stamped less than this long
 * after the rollout's own session_meta line. Copied history is stamped within ~0.4 s of
 * it; the earliest genuine first call seen is 2.4 s after. */
const CREATION_WINDOW_MS = 1000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** A snapshot's cumulative total: total_tokens, or input + output when that is missing. */
function cumulativeTotal(total: Record<string, unknown>): number {
  return n(total.total_tokens) || n(total.input_tokens) + n(total.output_tokens);
}

function snapshotKey(cumulative: number, last: unknown): string {
  const l = isObject(last) ? last : {};
  return `t:${cumulative}|${n(l.input_tokens)}|${n(l.cached_input_tokens)}|${n(l.output_tokens)}`;
}

function usageTriple(u: Record<string, unknown>): string {
  return `${n(u.input_tokens)}|${n(u.cached_input_tokens)}|${n(u.output_tokens)}`;
}

/** The key of the token event on one parsed line, or null when the line carries none. Two
 * rollouts hold the same key exactly when one copied the event from the other. */
function tokenEventKey(entry: any): string | null {
  const p = entry?.payload;
  if (entry?.type === "token_usage_record") {
    return typeof p?.response_id === "string" ? `r:${p.response_id}` : null;
  }
  if (entry?.type === "event_msg" && p?.type === "token_count" && isObject(p.info?.total_token_usage)) {
    return snapshotKey(cumulativeTotal(p.info.total_token_usage), p.info.last_token_usage);
  }
  return null;
}

/**
 * One pass over a rollout's lines, in file order. `parentKeys` are the token-event keys of
 * the rollout this one forked from; without them every token event inside the creation
 * window counts as inherited.
 */
export function codexLineParser(parentKeys?: CodexKeys | null): {
  push(line: string): void;
  finish(): CodexParsed;
} {
  const out: CodexParsed = {
    toolSessionId: null,
    model: "unknown",
    tokens: { ...ZERO },
    models: [],
    entryPoint: "cli",
    thinkingTokens: 0,
    skills: [], // Codex has no skills concept (v1) — always empty, omitted at ingest
    agents: [], // ...and no Task/subagent concept either
    timestamps: [],
    humanPromptTimestamps: [],
    messageCount: 0,
    lastMessageUuid: null,
    skipped: 0,
    totalLines: 0,
    usageEvents: [],
    tokenEvents: 0,
    parentId: null,
    parentWanted: false,
  };
  const byModel = new Map<string, TokenCounts>();

  // Cumulative totals already observed: a snapshot repeating one is a re-emit, not a call.
  const seen = new Set<number>();
  // Credited records still waiting for the snapshot that echoes them, oldest first.
  let pending: string[] = [];
  const responseIds = new Set<string>();
  // From the FIRST session_meta line only; a later one is a copied parent header.
  let metaSeen = false;
  let metaTs = NaN;
  let metaOrdinal = 0;
  let namesParent = false;
  let firstSnapshot = true;
  // Fallback for snapshots without last_token_usage: the running watermark over the
  // cumulative total (see codexDelta) and the previous snapshot's raw fields.
  let watermark = 0;
  let prevInput = 0;
  let prevCached = 0;
  let prevOutput = 0;
  let prevReasoning = 0;
  // Context occupancy: the FINAL token_count event's own `info` object, its timestamp string
  // (passed through verbatim, never reparsed), and the model in force at that moment -- each
  // overwritten on every token_count event, so only the LAST one in the file survives.
  let finalInfo: Record<string, unknown> | null = null;
  let finalAt: string | null = null;
  let finalContextModel = "unknown";

  const credit = (model: string, tokens: TokenCounts, reasoning: number, ts: number): void => {
    creditModel(byModel, model, tokens);
    out.thinkingTokens += reasoning;
    out.messageCount++;
    out.usageEvents!.push({ ts, model, tokens });
  };

  /** Credit one usage object as a call. False when it is not a call (no input, no output). */
  const creditUsage = (u: Record<string, unknown>, model: string, ts: number): boolean => {
    const input = n(u.input_tokens);
    const output = n(u.output_tokens);
    if (input + output === 0) return false;
    // input_tokens is INCLUSIVE of cached_input_tokens -- a malformed cached > input clamps
    // to the inclusive bound rather than crediting phantom reads.
    const cached = Math.min(n(u.cached_input_tokens), input);
    // output_tokens already includes reasoning_output_tokens -- it is not added again.
    credit(model, { input: input - cached, output, cacheRead: cached, cacheCreation: 0 }, n(u.reasoning_output_tokens), ts);
    return true;
  };

  /** Asked only of token events inside the creation window. */
  const inherited = (key: string | null): boolean => {
    if (parentKeys) return key !== null && parentKeys.has(key);
    if (out.parentId) out.parentWanted = true;
    return true;
  };

  const push = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    out.totalLines++;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      out.skipped++;
      return;
    }

    const p = entry?.payload ?? {};
    const ts = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    // A client writes thread_settings_applied when it merely opens a thread: not work, so
    // it must not extend the session's span. Every other dated line is activity.
    const opensThread = entry?.type === "event_msg" && p.type === "thread_settings_applied";
    if (Number.isFinite(ts) && !opensThread) out.timestamps.push(ts);
    const inWindow = Number.isFinite(ts) && Number.isFinite(metaTs) && ts - metaTs < CREATION_WINDOW_MS;

    switch (entry?.type) {
      case "session_meta":
        if (metaSeen) break;
        metaSeen = true;
        metaTs = ts;
        metaOrdinal = n(entry.ordinal);
        if (typeof p.id === "string") out.toolSessionId = p.id;
        if (typeof p.cwd === "string" && p.cwd) out.cwd = p.cwd;
        if (typeof p.forked_from_id === "string" && p.forked_from_id) out.parentId = p.forked_from_id;
        namesParent = out.parentId !== null || (typeof p.parent_thread_id === "string" && p.parent_thread_id !== "");
        break;
      case "turn_context":
        if (typeof p.model === "string" && p.model) out.model = p.model;
        if (typeof p.entryPoint === "string" && p.entryPoint) {
          out.entryPoint = p.entryPoint === "vscode" ? "codex-vscode" : p.entryPoint;
        }
        break;
      case "token_usage_record": {
        const usage = p.usage;
        if (!isObject(usage)) break;
        out.tokenEvents++;
        if (inWindow && inherited(tokenEventKey(entry))) break;
        if (typeof p.response_id === "string") {
          if (responseIds.has(p.response_id)) break;
          responseIds.add(p.response_id);
        }
        // The record's own model id is better than the turn context where it carries one.
        const model = typeof p.model === "string" && p.model ? p.model : out.model;
        if (creditUsage(usage, model, ts)) pending.push(usageTriple(usage));
        break;
      }
      case "event_msg": {
        if (p.type === "user_message") {
          if (Number.isFinite(ts)) out.humanPromptTimestamps.push(ts);
          break;
        }
        if (p.type !== "token_count") break;
        const info = p.info;
        if (isObject(info)) {
          finalInfo = info;
          finalAt = typeof entry.timestamp === "string" ? entry.timestamp : null;
          finalContextModel = out.model;
        }
        const total = info?.total_token_usage;
        if (!isObject(total)) break;
        out.tokenEvents++;
        const cumulative = cumulativeTotal(total);
        if (cumulative <= 0) break;
        const first = firstSnapshot;
        firstSnapshot = false;
        if (seen.has(cumulative)) break; // a re-emit, whatever its last usage says
        seen.add(cumulative);

        // Keep the fallback baseline current on every new snapshot, so a snapshot without
        // last_token_usage always diffs against the one before it.
        const next = codexDelta(watermark, cumulative);
        const stale = cumulative < watermark && next.watermark === watermark;
        watermark = next.watermark;
        let delta: TokenCounts | null = null;
        let deltaReasoning = 0;
        if (!stale) {
          const snapInput = n(total.input_tokens);
          const snapCached = Math.min(n(total.cached_input_tokens), snapInput);
          // Clamp at 0: a reset re-bases with zero credit and a malformed snapshot must not
          // produce negatives.
          const dInput = Math.max(0, snapInput - prevInput);
          const dCached = Math.max(0, snapCached - prevCached);
          const dOutput = Math.max(0, n(total.output_tokens) - prevOutput);
          deltaReasoning = Math.max(0, n(total.reasoning_output_tokens) - prevReasoning);
          delta = { input: Math.max(0, dInput - dCached), output: dOutput, cacheRead: dCached, cacheCreation: 0 };
          prevInput = snapInput;
          prevCached = snapCached;
          prevOutput = n(total.output_tokens);
          prevReasoning = n(total.reasoning_output_tokens);
        }

        if (inWindow && inherited(tokenEventKey(entry))) break;

        const last = info.last_token_usage;
        if (!isObject(last)) {
          // The first snapshot of a rollout that names a parent, or continues an earlier
          // ordinal sequence, is the total it started from: it only seeds the baseline.
          if (first && (namesParent || metaOrdinal > 0)) break;
          if (!delta) break;
          if (delta.input || delta.cacheRead || delta.output) credit(out.model, delta, deltaReasoning, ts);
          else out.thinkingTokens += deltaReasoning;
          break;
        }
        // This snapshot echoes a record already credited: drop it and every older record
        // still waiting (their echoes never came).
        const echoed = pending.indexOf(usageTriple(last));
        if (echoed !== -1) {
          pending = pending.slice(echoed + 1);
          break;
        }
        // A rollout that continues an earlier ordinal sequence restates the state it
        // started from; a call made here would have arrived as a record first.
        if (first && metaOrdinal > 0) break;
        creditUsage(last, out.model, ts);
        break;
      }
      default:
        break;
    }
  };

  const finish = (): CodexParsed => {
    // Usage that arrived BEFORE the first turn_context was credited to "unknown". When the
    // rollout names exactly ONE real model, that usage can only have been that model's --
    // fold it in (buckets AND usage events) so the session prices instead of reading as
    // $0. Two or more real models: leave it "unknown"; guessing which one would be an
    // estimate presented as fact.
    const unknownBucket = byModel.get("unknown");
    const realIds = [...byModel.keys()].filter((id) => id !== "unknown");
    if (unknownBucket && realIds.length === 1) {
      const only = realIds[0]!;
      creditModel(byModel, only, unknownBucket);
      byModel.delete("unknown");
      for (const ev of out.usageEvents ?? []) if (ev.model === "unknown") ev.model = only;
    }
    out.models = foldModelBuckets(byModel);
    for (const bucket of byModel.values()) addTokens(out.tokens, bucket);

    // Context occupancy: derived ONLY from the FINAL token_count event's own info --
    // fail-soft when it never carried a real last_token_usage.input_tokens (no guess, no
    // fallback to an earlier event's value).
    if (finalInfo) {
      const ltu = finalInfo.last_token_usage;
      if (isObject(ltu) && typeof ltu.input_tokens === "number") {
        const mcw = finalInfo.model_context_window;
        out.context = {
          occupancyTokens: ltu.input_tokens,
          model: finalContextModel,
          windowTokens: typeof mcw === "number" ? mcw : undefined,
          at: finalAt ?? undefined,
        };
      }
    }

    out.timestamps.sort((a, b) => a - b);
    out.humanPromptTimestamps.sort((a, b) => a - b);
    return out;
  };

  return { push, finish };
}

/** Parse a rollout held in memory. Files go through readCodexRollout, which streams. */
export function parseCodexRollout(content: string, parentKeys?: CodexKeys | null): CodexParsed {
  const parser = codexLineParser(parentKeys);
  for (const line of content.split("\n")) parser.push(line);
  return parser.finish();
}

// ---- Rollout files ----------------------------------------------------------------------

/** Codex compresses cold rollouts to rollout-*.jsonl.zst. */
export function isCodexRolloutName(name: string): boolean {
  return name.startsWith("rollout-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));
}

export function isCompressedRollout(path: string): boolean {
  return path.endsWith(".zst");
}

/** A rollout path without its .jsonl or .jsonl.zst suffix: the same for both copies of one
 * rollout. */
export function rolloutStem(path: string): string {
  return path.replace(/\.jsonl(\.zst)?$/, "");
}

/** The thread id a rollout's file name ends in, or null when the name carries none. */
export function rolloutThreadId(path: string): string | null {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(rolloutStem(path));
  return m ? m[1]! : null;
}

/** Built-in zstd arrived after Node 20, which package.json still allows. Detected once, on
 * the function itself rather than a version number. */
const ZSTD_AVAILABLE = typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === "function";

/** Whether this Node can read a compressed rollout. */
export function codexZstdAvailable(): boolean {
  return ZSTD_AVAILABLE;
}

/**
 * The byte range of every data frame in a zstd file, or null when the file does not end
 * exactly at the end of a frame. Node's decompressor needs both facts handed to it: it ends
 * quietly on a truncated stream (a file still being written, an interrupted copy) after
 * handing over whatever decoded, and it stops after the first frame of a file that holds
 * several. Frame and block headers give every size without decompressing anything.
 */
function zstdFrames(path: string): { start: number; end: number }[] | null {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const head = Buffer.alloc(4);
    const read = (at: number, len: number): boolean => at + len <= size && readSync(fd, head, 0, len, at) === len;
    const frames: { start: number; end: number }[] = [];
    let at = 0;
    while (at < size) {
      const start = at;
      if (!read(at, 4)) return null;
      const magic = head.readUInt32LE(0);
      at += 4;
      if (magic >>> 4 === 0x184d2a5) {
        // A skippable frame: a 4-byte length, then that many bytes of no content.
        if (!read(at, 4)) return null;
        at += 4 + head.readUInt32LE(0);
        if (at > size) return null;
        continue;
      }
      if (magic !== 0xfd2fb528 || !read(at, 1)) return null;
      const descriptor = head[0]!;
      const singleSegment = (descriptor & 0x20) !== 0;
      const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6]!;
      const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 3]!;
      at += 1 + (singleSegment ? 0 : 1) + dictionaryIdBytes + contentSizeBytes;
      for (;;) {
        if (!read(at, 3)) return null;
        const block = head.readUIntLE(0, 3);
        const type = (block >> 1) & 3;
        if (type === 3) return null;
        // An RLE block stores one byte however long it decodes to.
        at += 3 + (type === 1 ? 1 : block >> 3);
        if (block & 1) break;
      }
      if (descriptor & 4) at += 4; // content checksum
      if (at > size) return null;
      frames.push({ start, end: at });
    }
    return frames.length ? frames : null;
  } finally {
    closeSync(fd);
  }
}

/** A rollout's bytes in file order: the file itself, or each of its zstd frames decoded. */
async function* rolloutChunks(path: string): AsyncGenerator<Buffer> {
  if (!isCompressedRollout(path)) {
    yield* createReadStream(path);
    return;
  }
  if (!ZSTD_AVAILABLE) throw new Error("zstd_unavailable");
  const frames = zstdFrames(path);
  if (!frames) throw new Error("zstd_truncated");
  for (const { start, end } of frames) {
    const file = createReadStream(path, { start, end: end - 1 });
    const unzip = (zlib as any).createZstdDecompress();
    file.on("error", (err) => unzip.destroy(err));
    yield* file.pipe(unzip);
  }
}

/**
 * Deliver a rollout's lines one at a time, plain or compressed, without ever holding the
 * whole file: the largest rollouts pass Node's string limit once decompressed.
 *
 * Lines split on LF only. node:readline is not used: it also splits on U+2028 and U+2029,
 * which are legal inside a JSON string and would cut a valid line into unparseable halves.
 * A trailing CR is left for the consumer to trim.
 *
 * Rejects when the file cannot be read, when it is compressed and this Node has no zstd,
 * and when a compressed file is truncated -- a partial rollout must not be summarized.
 */
export async function readRolloutLines(path: string, onLine: (line: string) => void): Promise<void> {
  // Bytes of a line that began in an earlier chunk. Splitting on the LF byte before
  // decoding keeps a multi-byte character that straddles two chunks intact.
  let carry: Buffer[] = [];
  const emit = (tail: Buffer): void => {
    onLine((carry.length ? Buffer.concat([...carry, tail]) : tail).toString("utf8"));
    carry = [];
  };
  for await (const chunk of rolloutChunks(path)) {
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      emit(chunk.subarray(start, nl));
      start = nl + 1;
    }
    if (start < chunk.length) carry.push(chunk.subarray(start));
  }
  if (carry.length) emit(Buffer.alloc(0));
}

/** Looks up the token-event keys of the rollout holding a given thread id; null when that
 * rollout is not on disk or cannot be read. */
export type CodexParentFinder = (threadId: string) => Promise<CodexKeys | null>;

/** The token-event keys of every token line in one rollout, including history it copied
 * itself -- so one level of lookup is enough for a fork of a fork. */
async function readCodexKeys(path: string): Promise<CodexKeys> {
  const keys = new Set<string>();
  await readRolloutLines(path, (line) => {
    if (!line.includes('"token_count"') && !line.includes('"token_usage_record"')) return;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const key = tokenEventKey(entry);
    if (key) keys.add(key);
  });
  return keys;
}

/**
 * A parent finder over one set of discovered rollouts: the parent of a fork is the file
 * whose name ends in the fork's forked_from_id. Key sets are read on first use and kept for
 * the life of the finder, so build one per pass. `pathOf` tells a parent that is not on
 * disk (undefined) from one that is there but could not be read (the finder resolves null
 * for both).
 */
export function codexParentFinder(
  paths: readonly string[],
): CodexParentFinder & { pathOf(threadId: string): string | undefined } {
  const byThread = new Map<string, string>();
  for (const path of paths) {
    const id = rolloutThreadId(path);
    if (id) byThread.set(id, path);
  }
  const cache = new Map<string, Promise<CodexKeys | null>>();
  const find: CodexParentFinder = (threadId) => {
    const path = byThread.get(threadId);
    if (!path) return Promise.resolve(null);
    let keys = cache.get(path);
    if (!keys) {
      keys = readCodexKeys(path).catch(() => null);
      cache.set(path, keys);
    }
    return keys;
  };
  return Object.assign(find, { pathOf: (threadId: string) => byThread.get(threadId) });
}

/**
 * Parse one rollout file. The parent rollout is consulted only when this one holds a token
 * event inside its creation window, which is the only case its keys can change the result;
 * the file is then read a second time with them.
 */
export async function readCodexRollout(path: string, findParent?: CodexParentFinder): Promise<CodexParsed> {
  const parse = async (parentKeys?: CodexKeys | null): Promise<CodexParsed> => {
    const parser = codexLineParser(parentKeys);
    await readRolloutLines(path, parser.push);
    return parser.finish();
  };
  const parsed = await parse();
  if (!parsed.parentWanted || !parsed.parentId || !findParent) return parsed;
  const parentKeys = await findParent(parsed.parentId);
  return parentKeys ? parse(parentKeys) : parsed;
}

// ---- The store, for the local views ------------------------------------------------------

/** A file's size and mtime, or null when it cannot be stat'ed. A rollout whose two values
 * are unchanged holds the same bytes. */
function fileStamp(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

interface KeptRollout {
  stamp: string;
  parsed: CodexParsed;
  /** The thread this parse asked the parent finder for, or null when it did not ask. */
  parentId: string | null;
  /** The parent file's stamp when its keys were read; null when no such file was on disk;
   * undefined when the file was there but unreadable, which is never kept as settled. */
  parentStamp?: string | null;
}

/** Rollouts the views parsed earlier in this process, by path. */
const keptRollouts = new Map<string, Promise<KeptRollout | null>>();

/**
 * Parse every given rollout for a local view. Within one process a rollout is parsed once
 * and parsed again only when its size or mtime changes, or when the parent it was judged
 * against appears, changes or disappears -- so the folds of one view share a single read
 * of the store, and a long-lived view (the dashboard, which reads on every request) pays
 * for the whole store once. A rollout that cannot be read is left out, never fatal, and
 * is tried again on the next call.
 *
 * The parsed objects are shared between calls: treat them as read-only. The upload path
 * does not come through here; its cursors already keep it from re-reading.
 */
export async function readCodexCorpus(paths: readonly string[]): Promise<{ path: string; parsed: CodexParsed }[]> {
  const finder = codexParentFinder(paths);
  const parentStampNow = (threadId: string): string | null => {
    const parent = finder.pathOf(threadId);
    return parent ? fileStamp(parent) : null;
  };
  const read = async (path: string, stamp: string): Promise<KeptRollout | null> => {
    let parentId: string | null = null;
    let parentStamp: string | null | undefined = null;
    try {
      const parsed = await readCodexRollout(path, async (threadId) => {
        parentId = threadId;
        const before = parentStampNow(threadId);
        const keys = await finder(threadId);
        parentStamp = keys ? before : finder.pathOf(threadId) ? undefined : null;
        return keys;
      });
      return { stamp, parsed, parentId, parentStamp };
    } catch {
      return null;
    }
  };

  const out: { path: string; parsed: CodexParsed }[] = [];
  for (const path of paths) {
    const stamp = fileStamp(path);
    if (stamp === null) {
      keptRollouts.delete(path);
      continue;
    }
    let kept = await keptRollouts.get(path);
    const current =
      kept != null &&
      kept.stamp === stamp &&
      (kept.parentId === null || (kept.parentStamp !== undefined && kept.parentStamp === parentStampNow(kept.parentId)));
    if (!current) {
      const reading = read(path, stamp);
      keptRollouts.set(path, reading);
      kept = await reading;
      // Not kept when the read failed, or when the file changed while it was being read.
      if ((!kept || fileStamp(path) !== stamp) && keptRollouts.get(path) === reading) keptRollouts.delete(path);
    }
    if (kept) out.push({ path, parsed: kept.parsed });
  }
  // A rollout that left the store (deleted, or swapped for its other copy) is not kept.
  const present = new Set(paths);
  for (const path of keptRollouts.keys()) if (!present.has(path)) keptRollouts.delete(path);
  return out;
}
