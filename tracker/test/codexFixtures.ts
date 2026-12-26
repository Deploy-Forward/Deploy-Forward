/**
 * Synthetic Codex rollout builders shared by the Codex counting tests.
 *
 * Every line is invented: the shapes mirror the three line types that carry usage
 * (`event_msg`/`token_count`, the top-level `token_usage_record`, and `compacted`), and the
 * values are small round numbers chosen so each expectation can be worked out by hand.
 *
 * A usage triple is `[input_tokens, cached_input_tokens, output_tokens]`, with an optional
 * fourth element for `reasoning_output_tokens`. `input_tokens` is INCLUSIVE of the cached
 * portion and `total_tokens` is `input_tokens + output_tokens`, as in real rollouts.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";
import { PARSER_EPOCH, type TrackerState } from "../src/config.ts";

export type Usage = [input: number, cached: number, output: number, reasoning?: number];

export const MODEL_A = "gpt-test-a";
export const MODEL_B = "gpt-test-b";

/** Thread ids are UUIDs in real rollout names; these are invented. */
export const ID_PARENT = "11111111-1111-4111-8111-111111111111";
export const ID_CHILD = "22222222-2222-4222-8222-222222222222";
export const ID_OTHER = "33333333-3333-4333-8333-333333333333";

/** Lightweight state for summarizeFile, as in the other per-harness test files. */
export const STATE = { repoHmacKey: "test-key", gapMs: 5 * 60_000 } as unknown as TrackerState;

function usageObject(u: Usage): Record<string, number> {
  return {
    input_tokens: u[0],
    cached_input_tokens: u[1],
    output_tokens: u[2],
    reasoning_output_tokens: u[3] ?? 0,
    total_tokens: u[0] + u[2],
  };
}

export function meta(
  ts: string,
  o: { id: string; ordinal?: number; forked_from_id?: string; cwd?: string },
): string {
  const { ordinal, ...payload } = o;
  return JSON.stringify({
    timestamp: ts,
    type: "session_meta",
    ...(ordinal === undefined ? {} : { ordinal }),
    payload,
  });
}

export function ctx(ts: string, model: string): string {
  return JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } });
}

/** A `token_count` snapshot: the cumulative counter so far plus the size of the latest call. */
export function snap(ts: string, cumulative: Usage, last: Usage): string {
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: usageObject(cumulative), last_token_usage: usageObject(last), model_context_window: 400000 },
    },
  });
}

/** An older-shape snapshot: the cumulative counter only, no `last_token_usage`. */
export function totalsOnly(ts: string, cumulative: Usage): string {
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: usageObject(cumulative) } },
  });
}

/** One `token_usage_record` line: one model response. */
export function rec(ts: string, responseId: string, usage: Usage, o: { model?: string } = {}): string {
  return JSON.stringify({
    timestamp: ts,
    type: "token_usage_record",
    payload: {
      response_id: responseId,
      ...(o.model ? { model: o.model } : {}),
      turn_id: "turn-1",
      thread_id: "thread-1",
      usage: usageObject(usage),
    },
  });
}

/** A `compacted` line carrying a nested copy of the record that performed the compaction. */
export function compacted(ts: string, responseId: string, usage: Usage): string {
  return JSON.stringify({
    timestamp: ts,
    type: "compacted",
    payload: {
      compaction_response_id: responseId,
      latest_token_usage_record: { response_id: responseId, usage: usageObject(usage) },
    },
  });
}

/** The line a client writes when it opens a thread: no model call. */
export function settings(ts: string): string {
  return JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "thread_settings_applied" } });
}

export function userMessage(ts: string): string {
  return JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "user_message" } });
}

export function rollout(...lines: string[]): string {
  return lines.join("\n") + "\n";
}

/** True when this Node can produce a compressed fixture. */
export const CAN_COMPRESS = typeof (zlib as any).zstdCompressSync === "function";

export function zstd(content: string): Buffer {
  return (zlib as any).zstdCompressSync(Buffer.from(content, "utf8"));
}

/** `rollout-<stamp>-<id>.jsonl` under the dated layout Codex uses. */
export function rolloutPath(root: string, id: string, ext: ".jsonl" | ".jsonl.zst" = ".jsonl", day = "01"): string {
  return join(root, "2026", "03", day, `rollout-2026-03-${day}T10-00-00-${id}${ext}`);
}

export function writeRollout(path: string, content: string | Buffer): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export interface CodexHome {
  /** DF_HOME: holds this test's own state.json. */
  home: string;
  /** DF_CODEX_SESSIONS. */
  root: string;
  /** One entry per ingest request the pass made. */
  calls: { sessions: any[] }[];
  statePath: string;
}

/**
 * A temp tracker home plus a temp Codex sessions root, with every other harness home
 * pinned to an empty directory and the ingest endpoint replaced by a recorder. Restores
 * the environment and `fetch` when the test ends.
 */
export function codexHome(
  t: { after: (fn: () => void) => void },
  o: { state?: Record<string, unknown> } = {},
): CodexHome {
  const home = mkdtempSync(join(tmpdir(), "df-home-cx-"));
  const root = mkdtempSync(join(tmpdir(), "df-codex-cx-"));
  const empty = mkdtempSync(join(tmpdir(), "df-empty-cx-"));
  const statePath = join(home, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      apiBase: "http://mock.invalid/api",
      deviceToken: "test-token",
      uid: null,
      handle: null,
      repoHmacKey: "k".repeat(64),
      cursors: {},
      threadDigests: {},
      parserEpoch: PARSER_EPOCH,
      gapMs: 5 * 60 * 1000,
      ...(o.state ?? {}),
    }),
  );

  const pins: Record<string, string> = {
    DF_HOME: home,
    DF_CODEX_SESSIONS: root,
    DF_CLAUDE_PROJECTS: join(empty, "no-claude-here"),
    DF_GROK_HOME: join(empty, "no-grok-here"),
    DF_PI_HOME: join(empty, "no-pi-here"),
    DF_OPENCLAW_HOME: join(empty, "no-openclaw-here"),
    DF_OPENCODE_HOME: join(empty, "no-opencode-here"),
    DF_HERMES_HOME: join(empty, "no-hermes-here"),
    DF_COPILOT_HOME: join(empty, "no-copilot-here"),
    DF_GEMINI_HOME: join(empty, "no-gemini-here"),
    DF_ANTIGRAVITY_HOME: join(empty, "no-antigravity-here"),
  };
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(pins)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }

  const calls: { sessions: any[] }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return { ok: true, json: async () => ({ accepted: body.sessions.length, flagged: 0 }) };
  }) as any;
  t.after(() => {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  return { home, root, calls, statePath };
}

/** Every session uploaded across all requests, keyed by `toolSessionId`. */
export function uploadedById(calls: { sessions: any[] }[]): Map<string, any> {
  return new Map(calls.flatMap((c) => c.sessions).map((s: any) => [s.toolSessionId, s]));
}
