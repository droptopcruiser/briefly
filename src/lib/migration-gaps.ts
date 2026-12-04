/**
 * P2 gap generation — pure, client-safe.
 *
 * Expand a rubric book across a matter's parties and emit what's outstanding, each item
 * scoped to the right person (Applicant | Sponsor | Employer) or the matter bucket:
 *  - `document_present` → a Gap, unless N/A for that party or already provided.
 *  - `document_valid_until` / `date` → an empty-but-typed date slot (filled in P3, never guessed).
 *  - `fact` → only when a source supplies it (skipped here until we read one).
 *  - `human_only` → NEVER emitted; the adviser's judgment.
 * Nothing is invented; an item with no applicable party simply doesn't appear.
 */

import type { MigrationProfile, Applicant, Gap } from "./types";
import type { MigBook, MigItem, NaCond } from "./migration-books";
import type { MigrationDateSlot } from "./migration-dates";
import { textFlagGaps, currentStatusStreams } from "./migration-cues";
import { fillDatesFromText, slotStatus } from "./migration-dates";

// Kept as a local literal (must match MATTER_PARTY_ID in migration.ts) so this module has
// only type imports and stays unit-testable headlessly.
const MATTER_PARTY_ID = "matter";
function principalOf(profile: MigrationProfile): Applicant | null {
  return profile.applicants.find((a) => a.role === "principal") ?? profile.applicants[0] ?? null;
}

export interface MigItemsResult {
  gaps: Gap[];
  /** Empty-but-typed date slots (validity windows, lodgement); filled from cited spans in P3. */
  dateSlots: MigrationDateSlot[];
}

// Demonym → country, for police-cert labels ("Chinese" → "Police certificate (China)").
const COUNTRY: Record<string, string> = {
  chinese: "China", indian: "India", filipino: "Philippines", british: "United Kingdom",
  american: "United States", australian: "Australia", "south african": "South Africa",
  brazilian: "Brazil", german: "Germany", french: "France", japanese: "Japan", korean: "Korea",
};
function countryOf(a: Applicant | null): string | null {
  if (!a?.nationality) return null;
  return COUNTRY[a.nationality.toLowerCase()] ?? a.nationality;
}

interface Target {
  personId: string;
  applicant: Applicant | null;
}

function resolveScope(scope: MigItem["scope"], profile: MigrationProfile): Target[] {
  switch (scope) {
    case "each_applicant":
      return profile.applicants.map((a) => ({ personId: a.id, applicant: a }));
    case "principal": {
      const p = principalOf(profile);
      return p ? [{ personId: p.id, applicant: p }] : [];
    }
    case "child":
      return profile.applicants.filter((a) => a.role === "child" || a.role === "dependent").map((a) => ({ personId: a.id, applicant: a }));
    case "worker":
      return profile.applicants[0] ? [{ personId: profile.applicants[0].id, applicant: profile.applicants[0] }] : [];
    case "sponsor":
      return profile.sponsor ? [{ personId: profile.sponsor.id, applicant: null }] : [];
    case "employer":
      return profile.employer ? [{ personId: profile.employer.id, applicant: null }] : [];
    case "matter":
      return [{ personId: MATTER_PARTY_ID, applicant: null }];
  }
}

/**
 * INZ eligibility checks the adviser must weigh — raised from the stream + the stated facts,
 * never a verdict. These are the "is this even the right application?" flags that a prep tool
 * should surface before the document chase, e.g. a visitor-visa holder who cannot be granted
 * a work visa onshore.
 */
function inzCheckGaps(book: MigBook, profile: MigrationProfile, submission: string): Gap[] {
  const out: Gap[] = [];
  const principal = principalOf(profile);

  // Onshore read from the TEXT (not just Haiku's location field, which often stays unknown):
  // an explicit "currently in Auckland / here in NZ" counts.
  const onshore =
    principal?.location === "onshore" ||
    /\b(currently (?:in|living in|based in|here)|here in|living in nz|in new zealand now|onshore)\b/i.test(submission) ||
    /\b(?:currently |now )?(?:in|here in|based in|living in)\s+(?:auckland|wellington|christchurch|hamilton|dunedin|tauranga|napier|nelson|queenstown)\b/i.test(submission);

  // Change-of-status: a visitor-visa holder onshore generally CANNOT be granted a work or
  // student visa in New Zealand (INZ instructions) — a threshold eligibility question.
  if ((book.stream === "aewv" || book.stream === "student") && onshore && currentStatusStreams(submission).includes("visitor")) {
    out.push({
      key: "visitor_change_of_status",
      label: "Onshore on a visitor visa — change-of-status restriction",
      kind: "field",
      reason: "A visitor-visa holder in New Zealand generally cannot be granted a work or student visa onshore. Confirm an exception applies, or that the application must be made offshore.",
      ...(principal ? { personId: principal.id } : {}),
    });
  }

  // Residence: the eligibility PATHWAY is never assumed — confirm the category (Green List
  // straight-to-residence, work-to-residence, SMC points). File-level, not an orphan.
  if (book.stream === "resident") {
    out.push({
      key: "residence_pathway",
      label: "Residence eligibility pathway not established",
      kind: "field",
      reason: "Confirm the residence category and eligibility (Green List straight-to-residence / work-to-residence / SMC points) — not yet established from the enquiry.",
      personId: MATTER_PARTY_ID,
    });
  }

  return out;
}

function naApplies(na: NaCond | undefined, t: Target, profile: MigrationProfile): boolean {
  if (!na) return false;
  if (na.when === "not_onshore") return !!t.applicant && t.applicant.location !== "onshore";
  if (na.when === "child") return !!t.applicant && (t.applicant.role === "child" || t.applicant.role === "dependent");
  if (na.when === "sponsor_status") return profile.sponsor?.status === na.equals;
  return false;
}

/** Light "already provided" check — only trips on an explicit attach/enclosed/provided
 *  cue near the item's keyword, so we never mistake "can send" or "not done" for provided. */
function looksProvided(item: MigItem, submission: string): boolean {
  const s = submission.toLowerCase();
  const kw = item.label.toLowerCase().split(/\W+/).filter((w) => w.length > 4)[0];
  if (!kw || !s.includes(kw)) return false;
  return /\b(attached|enclosed|provided|uploaded|here is|i've sent|have sent)\b/.test(s);
}

export function buildMigrationGaps(
  book: MigBook,
  profile: MigrationProfile,
  submission: string,
  /** `${itemKey}:${personId}` for documents already attached — those items are satisfied. */
  attached: Set<string> = new Set(),
): MigItemsResult {
  const gaps: Gap[] = [];
  const dateSlots: MigrationDateSlot[] = [];

  for (const item of book.items) {
    if (item.type === "human_only" || item.type === "party" || item.type === "fact") continue; // never a gap; facts only when sourced (later)
    for (const t of resolveScope(item.scope, profile)) {
      const na = naApplies(item.na, t, profile);

      if (item.type === "document_valid_until" || item.type === "date") {
        // Date slots honour N/A EXCEPT `not_onshore`: a STATED current-visa expiry before
        // the lodgement target is a critical flag (the applicant would be unlawful at
        // lodgement) and must be captured even when onshore/offshore is unknown. An
        // offshore applicant who states no visa simply leaves the slot empty — harmless.
        if (na && item.na?.when !== "not_onshore") continue;
        dateSlots.push({ key: `${item.key}:${t.personId}`, itemKey: item.key, personId: t.personId, label: item.label, candidates: [] });
        continue;
      }
      if (na) continue;
      // document_present → a gap unless a document is attached for this item+person, or
      // it's stated as provided in the enquiry.
      if (attached.has(`${item.key}:${t.personId}`)) continue;
      if (looksProvided(item, submission)) continue;
      const country = item.perCountry ? countryOf(t.applicant) : null;
      const label = country ? `${item.label} (${country})` : item.label;
      gaps.push({
        key: `${item.key}_${t.personId}`,
        label,
        kind: "document",
        reason: `Required by the ${book.name} rulebook.`,
        personId: t.personId,
      });
    }
  }

  // A STATED validity date means the document's key detail is already on file — don't also
  // chase the document itself as "not provided" (e.g. "my passport expires 1 Mar 2027" ⇒
  // the passport document gap is satisfied). Pair each validity date to its document.
  const DOC_FOR_DATE: Record<string, string> = {
    passport_expiry: "passport",
    current_visa_expiry: "current_visa",
    police_cert_validity: "police_cert",
    emedical_validity: "emedical",
  };
  const satisfiedByDate = new Set<string>();
  for (const s of fillDatesFromText(dateSlots, submission, profile)) {
    const doc = DOC_FOR_DATE[s.itemKey];
    const st = slotStatus(s);
    if (doc && (st.state === "set" || st.state === "resolved")) satisfiedByDate.add(`${doc}_${s.personId}`);
  }
  const pruned = gaps.filter((g) => !satisfiedByDate.has(g.key));

  // The text-driven flags (character issue · unnamed dependants · uncertain date) and the
  // INZ eligibility checks ride on EVERY consumer of this function — matter page, Matters
  // queue and the draft — so a flag can never show in one place and vanish in another.
  pruned.push(...textFlagGaps(submission, { applicants: profile.applicants, sponsor: profile.sponsor }));
  pruned.push(...inzCheckGaps(book, profile, submission));

  return { gaps: pruned, dateSlots };
}
