import { jsonCall } from "./anthropic";
import { extractMigration, sentences, locationFromText, nationalityFromText, type MigrationExtraction } from "./migration-extract";
import { sanitizeLlm, type LlmOut } from "./migration-llm-sanitize";
import { stripTestPrefix, writerIsSponsorCue, parentsOf } from "./migration-cues";
import type { MigrationStream } from "./types";

/**
 * Guarded Haiku extraction for migration matters — "the model proposes, the code
 * disposes". Haiku reads any real, messily-worded enquiry into the party structure the
 * deterministic extractor produces from hand-coded cues; `sanitizeLlm` (pure, tested)
 * enforces the product's promises:
 *
 *  - No judgment fields in the schema → a genuineness / pay-threshold / English verdict
 *    can never come back as a fact (human_only stays human_only).
 *  - Attributes are NESTED under their party → a fact can't be placed on the wrong person.
 *  - Every nationality / location must quote a real sentence, verified in the sanitizer.
 *  - The stream (book) is the deterministic classifier's, never Haiku's.
 *  - Any failure (no key, error, no applicant) falls back to the deterministic extractor.
 */

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    applicants: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          full_name: { type: "string" },
          role: { type: "string", enum: ["principal", "partner", "child", "dependent"] },
          nationality: { type: ["string", "null"] },
          nationality_source: { type: ["string", "null"] },
          location: { type: ["string", "null"] },
          location_source: { type: ["string", "null"] },
          passport_no: { type: ["string", "null"] },
        },
        required: ["full_name", "role"],
      },
    },
    sponsor: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: { full_name: { type: "string" }, status: { type: ["string", "null"] } },
      required: ["full_name"],
    },
    employer: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: { legal_name: { type: "string" }, nzbn: { type: ["string", "null"] } },
      required: ["legal_name"],
    },
  },
  required: ["applicants"],
} as const;

const SYSTEM = `You read an immigration enquiry for a New Zealand adviser and extract ONLY the people and the plain facts actually stated. This is a preparation tool: never infer, never judge, never invent.

Rules:
- The PRINCIPAL applicant is the person applying (usually the author). Additional applicants are others explicitly included in THIS application.
- The New Zealander partner/spouse is the SPONSOR, not an applicant — unless the text says they are also applying. Put them in "sponsor", never in "applicants".
- A named EMPLOYER (job offer / AEWV) goes in "employer", only when a company is actually named.
- Children only when NAMED. Never invent a person to match "two kids".
- location = the person's CURRENT location. "currently in Auckland" → onshore. A wish to "stay in"/"move to" NZ is NOT a current location. A PLACE OF BIRTH is NOT a current location. If not clearly stated, use "unknown".
- nationality only when stated (e.g. "Chinese passport" → Chinese).
- For every nationality and location you fill, "*_source" MUST be the exact verbatim sentence from the email that states it. If you cannot quote it, leave the value null.
- NEVER output any judgment: whether a relationship is genuine, whether pay meets a threshold, whether English is sufficient, likely outcome. Those are the adviser's and are not requested.`;

/** Guarded Haiku extraction. Throws on model error; caller falls back to deterministic. */
export async function extractMigrationLLM(submission: string, stream: MigrationStream): Promise<MigrationExtraction> {
  const { data } = await jsonCall<LlmOut>({
    system: SYSTEM,
    user: submission,
    schema: SCHEMA as unknown as Record<string, unknown>,
    maxTokens: 1500,
  });
  return sanitizeLlm(data, submission, stream);
}

const firstName = (f: string) => f.trim().split(/\s+/)[0]?.toLowerCase() || f.toLowerCase();

/**
 * Backfill location / nationality that Haiku left blank, from the DETERMINISTIC cues run
 * over the person's own sentences — and, for a SINGLE-applicant file, over the whole
 * email (so a pronoun reference like "He's already in Christchurch" still lands). Haiku
 * owns who's who; the deterministic cues own these two attributes and carry a real
 * source. This is what keeps "in Christchurch" → onshore (and, via na:not_onshore, the
 * current-visa item on the list).
 */
function backfill(llm: MigrationExtraction, submission: string): MigrationExtraction {
  const applicants = llm.profile.applicants.map((a) => ({ ...a }));
  const facts = [...llm.facts];
  const segs = sentences(submission);
  const single = applicants.length === 1;
  for (const a of applicants) {
    const fn = firstName(a.fullName);
    const named = segs.filter((s) => new RegExp(`\\b${fn}\\b`, "i").test(s));
    // Their own sentences; for a lone applicant, fall back to the whole email (pronouns).
    const scope = named.length ? named : single ? segs : [];
    if (a.location === "unknown") {
      for (const s of scope) {
        const loc = locationFromText(s);
        if (loc !== "unknown") {
          a.location = loc;
          facts.push({ key: `${a.id}_location`, label: "Location", value: loc, present: true, source: s, personId: a.id });
          break;
        }
      }
    }
    if (!a.nationality) {
      for (const s of scope) {
        const nat = nationalityFromText(s);
        if (nat) {
          a.nationality = nat;
          facts.push({ key: `${a.id}_nationality`, label: "Nationality", value: nat, present: true, source: s, personId: a.id });
          break;
        }
      }
    }
  }
  return { ...llm, profile: { ...llm.profile, applicants }, facts };
}

/**
 * Reconcile Haiku's profile with the deterministic cue extractor — the BARS that keep the
 * two doors in step, so every structural fix lands on the keyed path too (not just keyless):
 *
 *  - Names: strip a leading "Test " from every party (titles, greetings, flags, date chips
 *    all read the name, so stripping here fixes them all at the source).
 *  - Visitor family case ("visitor visa for my parents"): the deterministic extractor names
 *    the WRITER as sponsor and the parents as applicants — adopt that structure wholesale,
 *    because Haiku's system prompt has no rule for a non-NZ-partner sponsor.
 *  - Missing dependants: a spouse/child the cues find but Haiku dropped ("Partner Grace and
 *    2 kids" → only Daniel) is appended, so the family is never silently narrowed.
 */
const strip = (n: string) => stripTestPrefix(n) ?? n;
const first = (n: string) => n.trim().split(/\s+/)[0]?.toLowerCase() ?? "";

export function reconcile(llm: MigrationExtraction, submission: string, stream: MigrationStream): MigrationExtraction {
  // Visitor family sponsorship: the deterministic extractor owns this structure.
  if (stream === "visitor" && writerIsSponsorCue(submission) && parentsOf(submission).length) {
    return extractMigration(submission, stream);
  }

  const det = extractMigration(submission, stream);
  const applicants = llm.profile.applicants.map((a) => ({ ...a, fullName: strip(a.fullName) }));
  // Dedup key: first name for real people (Haiku "Grace Smith" vs cue "Grace"); FULL name for
  // placeholder dependants ("Dependent child 1" vs "…2") so the count isn't collapsed to one.
  const key = (a: { fullName: string }) => (/^dependent child \d+$/i.test(a.fullName) ? a.fullName.toLowerCase() : first(a.fullName));
  const have = new Set(applicants.map(key));
  // Append people the cues found but Haiku missed — a dropped spouse AND the stated-but-
  // unnamed children (keep the cue's role; reindex the id).
  for (const d of det.profile.applicants) {
    if (key(d) && !have.has(key(d))) {
      applicants.push({ ...d, id: `a${applicants.length + 1}` });
      have.add(key(d));
    }
  }
  const sponsor = llm.profile.sponsor
    ? { ...llm.profile.sponsor, fullName: strip(llm.profile.sponsor.fullName) }
    : det.profile.sponsor;
  const employer = llm.profile.employer
    ? { ...llm.profile.employer, legalName: strip(llm.profile.employer.legalName) }
    : det.profile.employer;

  return { ...llm, profile: { ...llm.profile, applicants, sponsor, employer } };
}

/**
 * Extract via Haiku, falling back to the deterministic extractor on any failure OR when
 * Haiku finds no applicant (unset > wrong). We backfill location/nationality Haiku missed,
 * then reconcile names + party structure with the cues so the keyed path matches keyless.
 * Keyless callers use the deterministic extractor directly and never reach here.
 */
export async function extractMigrationGuarded(submission: string, stream: MigrationStream): Promise<MigrationExtraction> {
  try {
    const llm = await extractMigrationLLM(submission, stream);
    if (llm.profile.applicants.length > 0) return reconcile(backfill(llm, submission), submission, stream);
  } catch (err) {
    console.error("extractMigrationLLM failed — deterministic fallback:", err);
  }
  return extractMigration(submission, stream);
}
