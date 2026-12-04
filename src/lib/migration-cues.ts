import type { ApplicantLocation, MigrationStream } from "./types";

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

// ── Party cues — WHO is in the file, from the words. Same table, same discipline ───────
// NAME is case-sensitive on purpose: an `i` flag lets a cue swallow trailing lowercase
// words ("Mei is a…" would capture "Mei is a"). Capitalised runs of 1–3 words only.
export const NAME = "[A-Z][a-z]+(?:\\s+[A-Z][a-z]+){0,2}";
const COMPANY = "[A-Z][A-Za-z0-9&.'-]*(?:\\s+[A-Z0-9][A-Za-z0-9&.'-]*)*\\s+(?:Ltd|Limited|Inc|Incorporated|Pty|Company|Co\\.)";

/** The principal applicant's name — self-intro or an explicit worker/applicant cue. */
export function principalNameOf(text: string): string | null {
  return (
    text.match(new RegExp(`\\bI['’]?\\s?a?m\\s+(${NAME})`))?.[1] ??
    text.match(new RegExp(`\\b[Mm]y name is\\s+(${NAME})`))?.[1] ??
    text.match(new RegExp(`\\b(?:[Ww]orker|[Aa]pplicant|[Pp]rincipal applicant)[:\\s]+(${NAME})`))?.[1] ??
    text.match(new RegExp(`\\b(${NAME}),?\\s+here\\b`))?.[1] ??
    text.match(new RegExp(`\\b(?:This is|It'?s)\\s+(${NAME})`))?.[1] ??
    null
  );
}

/** A named spouse/partner ("my husband/wife/partner X"), or null. */
export function spouseNameOf(text: string): string | null {
  return text.match(new RegExp(`\\b[Mm]y (?:husband|wife|partner)\\s+(${NAME})`))?.[1] ?? null;
}

/** Named children ("our son/daughter/child/kid X"). */
export function childNamesOf(text: string): string[] {
  return [...text.matchAll(new RegExp(`\\b[Oo]ur (?:son|daughter|child|kid)\\s+(${NAME})`, "g"))].map((m) => m[1]);
}

/** A named employer company (job offer / employer cue, else any Ltd), or null. */
export function employerNameOf(text: string): string | null {
  const m =
    text.match(new RegExp(`\\b(?:[Jj]ob offer from|[Oo]ffer from|[Ee]mployer|[Ww]ork for|[Ee]mployed by)\\s+(${COMPANY})`)) ??
    text.match(new RegExp(`\\b(${COMPANY})`));
  return m?.[1]?.trim() ?? null;
}

/** In a person's own sentences: are they applying (an applicant), or the NZ side (sponsor)? */
export function isApplyingCue(ctx: string): boolean {
  return /\b(also apply|is applying|are applying|will apply|include (?:him|her|them)|joint)\b/i.test(ctx);
}
/** Explicit "not applying" / sponsor signal — this person is NOT an applicant. */
export function notApplyingCue(ctx: string): boolean {
  return /\b(not applying|isn'?t applying|won'?t apply|not part of (?:this|the) application|is (?:the|our|my) sponsor|sponsoring)\b/i.test(ctx);
}
/** NZ status → sponsor.status ("nz_citizen" | "resident"), or undefined. */
export function nzStatusOf(ctx: string): "nz_citizen" | "resident" | undefined {
  if (/\b(nz citizen|new zealand citizen|kiwi citizen|citizen of new zealand)\b/i.test(ctx)) return "nz_citizen";
  if (/\b(permanent resident|\bpr\b|\bresident\b)\b/i.test(ctx)) return "resident";
  return undefined;
}
export const NZ_STATUS = /\b(nz citizen|new zealand citizen|kiwi citizen|citizen of new zealand|permanent resident|\bpr\b|\bresident\b)\b/i;

// ── Routing cues — WHICH book, and why. classifyMigration is a thin caller of this ────
/** Purchase / conveyancing signals — presence blocks an immigration guess. */
export const PURCHASE = /\b(conveyanc\w*|settlement date|sale and purchase|\bLIM\b|property (?:purchase|sale)|\bvendor\b|first home|buying (?:a|an|the|our|my|in|at)\b)\b/i;

/** Stream cues, each with the phrase to show. Order = tie-break within one stream. */
export const STREAM_CUES: { stream: MigrationStream; re: RegExp; cue: string }[] = [
  { stream: "partner", re: /partner of a new zealander/i, cue: "“Partner of a New Zealander”" },
  // A partnership / partner-visa ASK — NOT a bare "my wife/husband", which is usually a
  // dependant on another stream (an AEWV applicant's spouse), not a Partner-of-NZer case.
  { stream: "partner", re: /\bpartnership\b|\bpartner (?:work )?visa\b/i, cue: "a partnership / partner visa" },
  { stream: "aewv", re: /\baewv\b|accredited employer|job (?:offer|check|token)/i, cue: "AEWV / a job offer" },
  { stream: "student", re: /student visa|confirmation of enrolment|\bcoe\b/i, cue: "a student visa" },
  { stream: "resident", re: /resident visa|residence/i, cue: "residence" },
  { stream: "visitor", re: /visitor visa/i, cue: "a visitor visa" },
];

/** Streams the writer explicitly told us to drop ("ignore the AEWV", "not doing student").
 *  This is the row that lets "Partner of a New Zealander … ignore AEWV" route to partner. */
export function ignoredStreams(text: string): MigrationStream[] {
  const out: MigrationStream[] = [];
  // verb · optional determiner/possessive (the/my/our/that/an…) · optional age adjective
  // (previous/earlier/first/last week's…) · the stream word. So "ignore my earlier AEWV",
  // "forget that first student visa", "scrap our previous partnership" all land.
  const re = /\b(?:ignore|forget|disregard|scrap|cancel|drop|withdraw|set aside|not doing|don'?t (?:treat|do|need|worry about)|no longer|never ?mind)\s+(?:(?:the|my|our|your|that|this|an?|its)\s+)?(?:(?:previous|old|earlier|prior|first|original|initial|last[\s-]?week'?s?)\s+)?(aewv|partnership|partner|student|residence|residency|resident|visitor|work visa|job (?:offer|check))/gi;
  for (const m of text.matchAll(re)) {
    const w = m[1].toLowerCase();
    if (w.startsWith("aewv") || w.startsWith("work") || w.startsWith("job")) out.push("aewv");
    else if (w.startsWith("partner")) out.push("partner");
    else if (w.startsWith("student")) out.push("student");
    else if (w.startsWith("resident") || w.startsWith("residenc")) out.push("resident");
    else if (w.startsWith("visitor")) out.push("visitor");
  }
  return [...new Set(out)];
}

/** Clauses — sentence and comma splits — so an ASK and a CURRENT-STATUS mention in the
 *  same enquiry can be told apart by which clause they sit in. */
function clausesOf(text: string): string[] {
  return text.split(/[.!?;\n]+|,\s+/).map((c) => c.trim()).filter(Boolean);
}

/** Verbs/phrases that mark a clause as the client's ASK (what they want to apply for),
 *  as opposed to narrating their current status. */
const ASK_RE = /\b(?:apply(?:ing)?|application|want(?:s|ing)?|wish(?:es|ing)?|hoping|keen|seeking|seek|after a|go(?:ing)? for|like to (?:apply|get)|visa for|for (?:my|our|her|his|their))\b/i;

/**
 * Streams named only as the applicant's CURRENT status ("on AEWV", "I'm on a resident
 * visa", "currently on a visitor visa", "here on a student visa") — context, never the
 * target book. Scans one clause or the whole text.
 */
export function currentStatusStreams(text: string): MigrationStream[] {
  const out: MigrationStream[] = [];
  const re = /\b(?:on|currently on|currently|hold(?:s|ing)?|here on|came (?:here )?on|in nz on|in new zealand on)\s+(?:a\s+|an\s+|my\s+|the\s+)?(aewv|visitor|student|work|working holiday|residence|residency|resident)\b(?:\s+visa)?/gi;
  for (const m of text.matchAll(re)) {
    const w = m[1].toLowerCase();
    if (w === "aewv" || w === "work" || w.startsWith("working")) out.push("aewv");
    else if (w === "visitor") out.push("visitor");
    else if (w === "student") out.push("student");
    else if (w.startsWith("resident") || w.startsWith("residenc")) out.push("resident");
  }
  return [...new Set(out)];
}

/**
 * Streams the client explicitly ASKS for — a stream cue sitting in an ask-clause
 * ("I want to apply for a Partner of a New Zealander visa", "visitor visa for my
 * parents"). A stream named only as current status inside that clause is excluded.
 */
export function askedStreams(text: string): MigrationStream[] {
  const out: MigrationStream[] = [];
  for (const cl of clausesOf(text)) {
    if (!ASK_RE.test(cl)) continue;
    const status = currentStatusStreams(cl);
    for (const c of STREAM_CUES) {
      if (c.re.test(cl) && !status.includes(c.stream)) out.push(c.stream);
    }
  }
  return [...new Set(out)];
}

/** The human cue phrase for a stream (for the "Routed because …" readout). */
export function cueForStream(stream: MigrationStream): string {
  return STREAM_CUES.find((c) => c.stream === stream)?.cue ?? stream;
}

// ── Person binding — cue → WHICH person. "Name in the span, or Unassigned." ────────────
export interface NamedParty { id: string; fullName: string }

/**
 * The one person-binding rule for a dated/attributed span:
 *   1. a party NAMED in the span wins (first/last name);
 *   2. a lone pronoun ("he/she/they") binds ONLY when exactly one applicant exists;
 *   3. otherwise null — Unassigned. Never default to the principal.
 * `applicantCount` is how many APPLICANTS (not sponsor/employer) the file has, so a
 * pronoun in a family file (2+) stays Unassigned rather than guessing.
 */
export function bindPersonInSpan(span: string, people: NamedParty[], applicantCount: number): string | null {
  const named = people.filter((p) => {
    const first = p.fullName.trim().split(/\s+/)[0].replace(/[^A-Za-z]/g, "");
    return first && new RegExp(`\\b${first}(?:'s)?\\b`, "i").test(span);
  });
  if (named.length === 1) return named[0].id;
  if (named.length > 1) return null; // two people named in one span → ambiguous
  if (applicantCount === 1 && /\b(he|she|they|his|her|their|him|them|i|me|my|mine)\b/i.test(span)) {
    return people.find((p) => p.id === "a1")?.id ?? null; // the sole applicant (author or pronoun)
  }
  return null;
}
