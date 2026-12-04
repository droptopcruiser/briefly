/**
 * P3 — migration date slots. Pure, client-safe, headless-testable.
 *
 * Fills the empty-but-typed date slots (passport expiry, police-cert acceptable-until,
 * eMedical validity per applicant; lodgement target on the matter) — but ONLY from a
 * cited span in the enquiry. No span → the slot stays empty; nothing is ever guessed or
 * derived ("settlement in 8 days" copy never appears on this path).
 *
 * The resolver is generic and keyed by slot (itemKey + personId), not a settlement enum:
 * two distinct sourced values for the same slot → a conflict that is KEPT UNRESOLVED
 * (both source-cited choices shown), never silently overwritten.
 *
 * Release B (migration): a validity date earlier than the lodgement target is
 * stale_before_lodgement. If the lodgement target is empty, nothing is flagged stale.
 */

import type { MigrationProfile } from "./types";
import { dateFieldOf, bindPersonInSpan } from "./migration-cues";

export interface DateCandidate {
  /** ISO YYYY-MM-DD. */
  value: string;
  /** The verbatim span it was read from. */
  source: string;
}

export interface MigrationDateSlot {
  key: string; // `${itemKey}:${personId}`
  itemKey: string; // passport_expiry | police_cert_validity | emedical_validity | lodgement_target
  personId: string; // applicant id | "matter"
  label: string;
  candidates: DateCandidate[];
  /** A value the human picked to resolve a conflict — clears it, others kept for audit. */
  resolvedValue?: string;
}

export type SlotStatus =
  | { state: "empty" }
  | { state: "set"; value: string; source: string }
  | { state: "conflict"; candidates: DateCandidate[] }
  | { state: "resolved"; value: string; source: string; candidates: DateCandidate[] };

/** Apply the human's saved conflict resolutions onto slots (by slot key). */
export function applyResolutions(slots: MigrationDateSlot[], resolutions: Record<string, string> = {}): MigrationDateSlot[] {
  return slots.map((s) => (resolutions[s.key] ? { ...s, resolvedValue: resolutions[s.key] } : s));
}

/** The effective ISO value of a slot (resolved wins, else a single set value), or null. */
export function slotValue(slot: MigrationDateSlot): string | null {
  const st = slotStatus(slot);
  return st.state === "set" || st.state === "resolved" ? st.value : null;
}

const VALIDITY_ITEMS = new Set(["passport_expiry", "police_cert_validity", "emedical_validity", "current_visa_expiry"]);
const LODGEMENT_ITEM = "lodgement_target";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const pad = (n: number) => String(n).padStart(2, "0");

/** Add N months to an ISO date (clamping the day to the target month's length). */
function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const base = new Date(Date.UTC(y, (m - 1) + months, 1));
  const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  return `${base.getUTCFullYear()}-${pad(base.getUTCMonth() + 1)}-${pad(Math.min(d, lastDay))}`;
}

/** Parse the first date in a span to ISO, or null. Only real, explicit dates. */
export function parseDate(span: string): string | null {
  let m = span.match(/\b(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})\b/); // 12 March 2028
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(+m[1])}`;
  m = span.match(/\b([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})\b/); // March 12, 2028
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[1].toLowerCase()])}-${pad(+m[2])}`;
  m = span.match(/\b(\d{4})-(\d{2})-(\d{2})\b/); // ISO
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = span.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/); // dd/mm/yyyy
  if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  return null;
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

const DATE_TOKEN = /\b(?:\d{1,2}\s+[A-Za-z]+\.?\s+\d{4}|[A-Za-z]+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})\b/g;

/**
 * Dated spans to classify. A single sentence can carry two different dated facts
 * ("My passport is valid until X and my student visa expires Y") — when it holds more
 * than one date, split it on and / ; / , so each date classifies on its own field.
 * A one-date sentence is left whole, so CONTINUES follow-on prose stays intact.
 */
function dateSpans(text: string): string[] {
  const out: string[] = [];
  for (const s of sentences(text)) {
    const n = (s.match(DATE_TOKEN) ?? []).length;
    if (n > 1) {
      for (const c of s.split(/\s+and\s+|;\s*|,\s+/).map((x) => x.trim()).filter(Boolean)) out.push(c);
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * Fill slot candidates from cited spans in the submission. Person is resolved by the
 * name mentioned in that span (matter for lodgement); an unnamed validity date fills
 * nothing (unset > wrong). Returns a new slot list; empties stay empty.
 */
export function fillDatesFromText(
  slots: MigrationDateSlot[],
  submission: string,
  profile: MigrationProfile,
): MigrationDateSlot[] {
  const out = slots.map((s) => ({ ...s, candidates: [...s.candidates] }));
  const named = [
    ...profile.applicants.map((a) => ({ id: a.id, fullName: a.fullName })),
    ...(profile.sponsor ? [{ id: profile.sponsor.id, fullName: profile.sponsor.fullName }] : []),
  ];

  // A second date about the SAME item in a follow-on sentence ("Also seeing 14 March
  // 2031 on another copy, not sure which is right.") continues the previous dated item,
  // so it lands on the same slot — that's how a conflict gets detected from real prose.
  const CONTINUES = /\b(?:also|another|other copy|on another|not sure which|the other one|(?:scanned|another) copy|copy (?:that )?looks like|looks like|scanned|second)\b/i;
  let lastKey: string | null = null;
  let lastPerson: string | null = null;

  for (const s of dateSpans(submission)) {
    const field = dateFieldOf(s);
    // A DOB span fills the person's date_of_birth slot (informational — NEVER a validity /
    // stale driver) and is never inherited by CONTINUES.
    if (field === "dob") {
      const dob = parseDate(s);
      if (dob) {
        const pid = bindPersonInSpan(s, named, profile.applicants.length) ?? (profile.applicants.length === 1 ? profile.applicants[0].id : null);
        const slot = pid ? out.find((sl) => sl.itemKey === "date_of_birth" && sl.personId === pid) : null;
        if (slot && !slot.candidates.some((c) => c.value === dob)) slot.candidates.push({ value: dob, source: s });
      }
      lastKey = null; lastPerson = null; continue;
    }
    let itemKey: string | null = field;
    let personId: string | null = null;
    // A visa line often carries TWO dates ("entered 11 Jan, visa ends 11 Jul") — take the
    // one after the end-cue, not the first (entry) date.
    let iso = parseDate(s);
    if (itemKey === "current_visa_expiry") {
      const m = s.match(/(?:ends?|expir\w+|valid until|until)\s+(?:on\s+)?(.+)$/i);
      if (m) { const e = parseDate(m[1]); if (e) iso = e; }
    }
    // A police certificate stated by ISSUE date is acceptable for 6 months — store the
    // acceptable-until so the stale-before-lodgement rule reads "older than 6 months at
    // lodgement". A stated "valid/acceptable until" date is kept as-is.
    if (itemKey === "police_cert_validity" && iso && /\b(issued|dated|obtained|got|from)\b/i.test(s) && !/\b(valid|acceptable)\s+(?:un)?til\b/i.test(s)) {
      iso = addMonthsIso(iso, 6);
    }
    if (!iso) continue;

    if (!itemKey) {
      if (lastKey && lastPerson && CONTINUES.test(s)) {
        itemKey = lastKey;
        personId = lastPerson;
      } else continue;
    } else if (itemKey === LODGEMENT_ITEM) {
      personId = "matter";
    } else {
      // The ONE person-binding rule: name in the span, else pronoun iff one applicant,
      // else Unassigned (never the principal). A lone-applicant validity date with no
      // name/pronoun still binds to that sole applicant — unambiguous; a family (2+)
      // stays unfilled. unset > wrong.
      personId = bindPersonInSpan(s, named, profile.applicants.length);
      if (!personId && VALIDITY_ITEMS.has(itemKey) && profile.applicants.length === 1) {
        personId = profile.applicants[0].id;
      }
    }
    if (!personId) continue;
    const slot = out.find((sl) => sl.itemKey === itemKey && sl.personId === personId);
    if (!slot) continue;
    if (!slot.candidates.some((c) => c.value === iso)) slot.candidates.push({ value: iso, source: s });
    lastKey = itemKey;
    lastPerson = personId;
  }
  return out;
}

/** A date READ from an attached document (bio page / MRZ), bound to person + item. */
export interface DocDate {
  itemKey: string;
  personId: string;
  value: string; // ISO
  source: string; // e.g. "passport.pdf (read)"
}

/** Document read-facts whose key is a validity slot → dated candidates, per person.
 *  A passport's own expiry becomes a sourced candidate on the conflict — evidence
 *  standing beside the claimed dates, never overwriting them. */
export function docDatesFrom(
  docs: { personId?: string; fileName: string; pendingFacts?: { key: string; value: string }[] }[],
): DocDate[] {
  const out: DocDate[] = [];
  for (const d of docs) {
    if (!d.personId) continue;
    for (const f of d.pendingFacts ?? []) {
      if (!VALIDITY_ITEMS.has(f.key)) continue;
      const iso = parseDate(f.value);
      if (iso) out.push({ itemKey: f.key, personId: d.personId, value: iso, source: `${d.fileName} (read)` });
    }
  }
  return out;
}

/** Merge document-sourced dates into the slots as extra candidates (dedup by value). */
export function mergeDocDates(slots: MigrationDateSlot[], docDates: DocDate[]): MigrationDateSlot[] {
  const out = slots.map((s) => ({ ...s, candidates: [...s.candidates] }));
  for (const d of docDates) {
    const slot = out.find((s) => s.itemKey === d.itemKey && s.personId === d.personId);
    if (!slot) continue;
    if (!slot.candidates.some((c) => c.value === d.value)) slot.candidates.push({ value: d.value, source: d.source });
  }
  return out;
}

export function slotStatus(slot: MigrationDateSlot): SlotStatus {
  const distinct = [...new Map(slot.candidates.map((c) => [c.value, c])).values()];
  // A human-picked value clears the conflict but keeps every candidate for audit.
  if (slot.resolvedValue) {
    const match = distinct.find((c) => c.value === slot.resolvedValue);
    return { state: "resolved", value: slot.resolvedValue, source: match?.source ?? "resolved by you", candidates: distinct };
  }
  if (distinct.length === 0) return { state: "empty" };
  if (distinct.length === 1) return { state: "set", value: distinct[0].value, source: distinct[0].source };
  return { state: "conflict", candidates: distinct };
}

/** Slot keys that are stale-before-lodgement (validity < lodgement). Empty when no lodgement. */
export function staleSlotKeys(slots: MigrationDateSlot[]): Set<string> {
  const stale = new Set<string>();
  const lodge = slots.find((s) => s.itemKey === LODGEMENT_ITEM);
  const lodgeVal = lodge ? slotValue(lodge) : null;
  if (!lodgeVal) return stale; // no lodgement target → nothing stale
  for (const s of slots) {
    if (!VALIDITY_ITEMS.has(s.itemKey)) continue;
    const v = slotValue(s); // resolved wins; a live conflict has no single value → not stale
    if (v && v < lodgeVal) stale.add(s.key);
  }
  return stale;
}

const SHORT: Record<string, string> = {
  passport_expiry: "passport", police_cert_validity: "NZPC", emedical_validity: "medical", current_visa_expiry: "visa",
};

export interface StripSeg { label: string; value: string | null; conflict: boolean; stale: boolean }

/** The migration strip: "Lodge {date|—} · Hua medical {…} · Hua NZPC {…} · Hua passport {…}" +
 *  the same per applicant where the slots exist. Never any settlement/finance copy. */
export function datesStrip(profile: MigrationProfile, slots: MigrationDateSlot[]): StripSeg[] {
  const stale = staleSlotKeys(slots);
  const seg = (slot: MigrationDateSlot | undefined, label: string): StripSeg | null => {
    if (!slot) return null;
    const st = slotStatus(slot);
    return {
      label,
      value: st.state === "set" || st.state === "resolved" ? st.value : null,
      conflict: st.state === "conflict",
      stale: stale.has(slot.key),
    };
  };
  const find = (itemKey: string, personId: string) => slots.find((s) => s.itemKey === itemKey && s.personId === personId);
  const out: (StripSeg | null)[] = [seg(find(LODGEMENT_ITEM, "matter"), "Lodge")];
  for (const a of profile.applicants) {
    const first = a.fullName.trim().split(/\s+/)[0];
    for (const k of ["emedical_validity", "police_cert_validity", "passport_expiry", "current_visa_expiry"]) {
      out.push(seg(find(k, a.id), `${first} ${SHORT[k]}`));
    }
  }
  return out.filter((x): x is StripSeg => x !== null);
}
