/**
 * P5c — visible migration routing. Pure, client-safe, headless-testable.
 *
 * Decides which NZ book an enquiry belongs to AND why (the cue), so the matter can show
 * "Routed to partner_of_nz_citizen because …" with Keep / Move / Unrouted. The rule is
 * conservative: a weak, absent, or MIXED cue (a purchase phrase alongside visa words) →
 * UNROUTED, never a guess. A purchase-shaped email never becomes partner or conveyancing;
 * the conveyancing book is simply unreachable from here. Returns null when the text has no
 * immigration OR purchase signal at all (a bookkeeping/other matter — no banner).
 */

import type { MigrationStream } from "./types";
import {
  STREAM_CUES,
  PURCHASE,
  ignoredStreams,
  askedStreams,
  currentStatusStreams,
  cueForStream,
} from "./migration-cues";

export type MigrationRouting =
  | { status: "routed"; stream: MigrationStream; cue: string }
  | { status: "unrouted"; reason: string };

/**
 * Route an enquiry to a book, and say why. Order of truth:
 *   1. an explicit ASK ("apply for residence", "visitor visa for my parents") wins —
 *      a lone clear ask routes; two different asks → Unrouted;
 *   2. otherwise fall back to cue hits, dropping streams the writer told us to ignore
 *      and streams named only as CURRENT status (context, not the target book).
 * Conservative throughout: a purchase phrase alongside visa words, or two competing
 * streams, → Unrouted, never a guess.
 */
export function classifyMigration(text: string): MigrationRouting | null {
  const purchase = PURCHASE.test(text);
  const ignored = ignoredStreams(text);

  // 1) The client's own words about what they want to apply for are the truth of it.
  const asked = askedStreams(text).filter((s) => !ignored.includes(s));
  if (!purchase && asked.length === 1) {
    return { status: "routed", stream: asked[0], cue: cueForStream(asked[0]) };
  }
  if (asked.length > 1) {
    return { status: "unrouted", reason: "more than one visa asked for — pick the book" };
  }

  // 2) No single clear ask → the remaining cue hits, minus ignored, minus current-status-only.
  let hits = STREAM_CUES.filter((c) => c.re.test(text)).filter((h) => !ignored.includes(h.stream));
  const status = currentStatusStreams(text);
  const nonStatus = hits.filter((h) => !status.includes(h.stream));
  if (nonStatus.length) hits = nonStatus; // current status is context when a target exists
  const streams = [...new Set(hits.map((h) => h.stream))];

  if (purchase && hits.length) return { status: "unrouted", reason: "mixed signals — purchase and visa cues; pick the book" };
  if (purchase && !hits.length) return { status: "unrouted", reason: "purchase-shaped — no visa stream" };
  if (!hits.length) return null; // not immigration-relevant → no banner
  if (streams.length > 1) return { status: "unrouted", reason: "mixed visa streams — pick the book" };

  return { status: "routed", stream: streams[0], cue: hits[0].cue };
}
