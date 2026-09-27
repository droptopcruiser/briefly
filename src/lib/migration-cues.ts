import type { ApplicantLocation } from "./types";

/**
 * THE cue table — one source of truth for "a date/attribute is owned by the words next to
 * it". Every extract path (deterministic, Haiku sanitiser, date fill) resolves through
 * here; no path invents a field outside this table, and no cue → don't fill (Unassigned
 * is success). Add a ROW here for a new phrasing — never a per-email special case.
 *
 * Rules are ordered; the first whose `all` cues match and whose `not` cue does NOT wins.
 * `not` is the "Never" column — it stops a field claiming a span that belongs elsewhere
 * (a DOB span is never a passport expiry; a passport line is never a visa-end date).
 */

export type DateField =
  | "dob"
  | "passport_expiry"
  | "emedical_validity"
  | "police_cert_validity"
  | "current_visa_expiry"
  | "lodgement_target";

const BORN = /\b(born|d\.?o\.?b\.?|date of birth|aged)\b/i;

const DATE_RULES: { field: DateField; all: RegExp[]; not?: RegExp }[] = [
  // born / DOB / aged → dob. NEVER passport, medical, lodge. (checked first so it wins)
  { field: "dob", all: [BORN] },
  // lodge / lodgement / aim to lodge → lodgement_target.
  { field: "lodgement_target", all: [/\b(lodge|lodgement|lodgment)\b/i] },
  // visa ends / visa expir / visitor … until → current_visa_expiry. NEVER passport.
  { field: "current_visa_expiry", all: [/\bvisa\b/i, /\b(ends?|expir\w*|valid until|until)\b/i], not: /passport/i },
  // passport + expir / valid until / habis berlaku → passport_expiry. NEVER dob / visa-end.
  // pas?sport also matches the Malay spelling "pasport" (paired with "habis berlaku").
  { field: "passport_expiry", all: [/pass?port/i, /\b(expir\w*|valid until|valid till)\b|habis berlaku/i], not: new RegExp(`${BORN.source}|visa (?:ends?|expir)`, "i") },
  // medical / eMedical / chest x-ray → medical. NEVER passport.
  { field: "emedical_validity", all: [/\b(medical|e-?medical|chest x-?ray)\b/i], not: /passport/i },
  // police / NZPC → police_cert_validity.
  { field: "police_cert_validity", all: [/\b(police|nzpc)\b/i] },
];

/** The date field a span's date belongs to, or null (no cue → leave it, Unassigned). */
export function dateFieldOf(span: string): DateField | null {
  for (const r of DATE_RULES) {
    if (r.all.every((re) => re.test(span)) && !(r.not && r.not.test(span))) return r.field;
  }
  return null;
}

// ── Location & nationality — same principle, the person's own present words ────────────

const NZ_PLACES = [
  "new zealand", "auckland", "wellington", "christchurch", "hamilton",
  "tauranga", "dunedin", "napier", "palmerston north", "queenstown",
];

/** onshore/offshore ONLY from a PRESENT-location cue ("currently/already/living in X").
 *  Intent ("move to NZ") and place of birth never count → unknown, never a guess. */
export function locationOf(span: string): ApplicantLocation {
  const m = span.match(/\b(?:currently|now|already|based|living|located|residing)\s+(?:in|at)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i);
  if (!m) return "unknown";
  const place = m[1].toLowerCase();
  if (NZ_PLACES.some((p) => place.includes(p))) return "onshore";
  return "offshore";
}

/** Nationality from a "<X> passport" or "nationality: X" phrase, or null. */
export function nationalityOf(span: string): string | null {
  return span.match(/\b([A-Z][a-z]+)\s+passport\b/)?.[1] ?? span.match(/\bnationality[:\s]+([A-Z][a-z]+)/i)?.[1] ?? null;
}
