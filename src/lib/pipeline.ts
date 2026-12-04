import { jsonCall, isConfigured } from "./anthropic";
import { SEED_RUBRICS } from "./rubrics";
import { computeGaps, computeReadiness } from "./gaps";
import { runMockPipeline } from "./mock";
import { extractMigration } from "./migration-extract";
import { extractMigrationGuarded } from "./migration-llm";
import { getBook } from "./migration-books";
import { buildMigrationGaps } from "./migration-gaps";
import { buildMigrationChase } from "./migration-chase";
import { classifyMigration } from "./migration-classify";
import { STREAM_LABEL, principalApplicant } from "./migration";
import type {
  Rubric,
  PipelineResult,
  ExtractedField,
  TimelineEvent,
  Gap,
  DraftEmail,
  MigrationProfile,
} from "./types";

/**
 * The agentic loop: Perceive → Reason → Act.
 *
 *   1. classify  — match the submission to a firm rubric        (Perceive/Reason)
 *   2. extract   — pull present facts + a sourced timeline       (Reason)
 *   3. gaps      — compare against rubric requirements (in code) (Reason)
 *   4. readiness — completeness score 0–100 (in code)            (Reason)
 *   5. draft     — follow-up email for missing items             (Act)
 *
 * Grounding rules (PRD §6, Safe Harbour):
 *   - Extraction fills only what is explicitly present; absent = null.
 *   - Gaps and readiness are computed deterministically, never by the model,
 *     so the score can't be fabricated.
 *   - The draft is only produced when something is missing; at 100% the matter
 *     is flagged ready for review and no email is drafted.
 */

interface ClassifyOut {
  rubricId: string;
  confidence: number;
  clientName: string;
  clientEmail: string;
}

interface ExtractedFieldRaw {
  key: string;
  value: string;
  present: boolean;
  source: string;
}

interface ExtractOut {
  summary: string;
  clientName: string;
  clientEmail: string;
  fields: ExtractedFieldRaw[];
  timeline: TimelineEvent[];
  documentsPresent: string[];
}

interface DraftOut {
  subject: string;
  body: string;
}

/** Stage 1 — classify the submission against the firm's rubrics. */
async function classify(
  submission: string,
  rubrics: Rubric[],
): Promise<{ out: ClassifyOut; costCents: number }> {
  const rubricList = rubrics
    .map(
      (r) => `- id: "${r.id}"\n  name: ${r.name}\n  vertical: ${r.vertical}\n  when: ${r.description}`,
    )
    .join("\n");

  const system = `You are the intake classifier for a professional services firm.
Match the client's submission to exactly one of the firm's matter-type rubrics below.
Pick the single best fit even if imperfect. Report your confidence (0-1).
Also extract the client's name and email IF they are explicitly stated; otherwise return "".
Never invent a name or email.

Rubrics:
${rubricList}`;

  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      rubricId: { type: "string", enum: rubrics.map((r) => r.id) },
      confidence: { type: "number" },
      clientName: { type: "string" },
      clientEmail: { type: "string" },
    },
    required: ["rubricId", "confidence", "clientName", "clientEmail"],
  };

  const { data, costCents } = await jsonCall<ClassifyOut>({
    system,
    user: submission,
    schema,
    maxTokens: 256,
  });
  return { out: data, costCents };
}

/** Stage 2 — extract structured facts and a sourced timeline. */
async function extract(
  submission: string,
  rubric: Rubric,
): Promise<{ out: ExtractOut; costCents: number }> {
  const fieldSpec = rubric.fields
    .map(
      (f) =>
        `- key: "${f.key}" (${f.label}${f.required ? ", REQUIRED" : ""}, type ${f.type}${
          f.options ? `, one of: ${f.options.join(" | ")}` : ""
        }): ${f.description}`,
    )
    .join("\n");
  const docSpec = rubric.documents
    .map((d) => `- key: "${d.key}" (${d.label}${d.required ? ", REQUIRED" : ""}): ${d.description}`)
    .join("\n");

  const system = `You extract structured facts from a client's unstructured submission for a "${rubric.name}" matter.

GROUNDING RULES:
- Extract facts the client STATES or CLEARLY INDICATES by a plain reading — read the message the way a careful person would. Examples: "my house at 5 Oak St" clearly indicates the property type is a house; "our apartment" → apartment; "my husband James" indicates the partner's name is James; "we're a Pte Ltd" indicates the business structure. A fact does not need to be spelled out in field-label form to count.
- But do NOT fabricate or guess facts the message gives no basis for. If a field is neither stated nor clearly indicated, set present=false, value="", source="".
- For each present fact, quote the exact snippet it was drawn from in "source" (the words that show it — e.g. "my house"). When a field is an enum, map to the closest allowed option.
- Dates: normalise to YYYY-MM-DD when a full date is given; otherwise keep the stated form (e.g. "March 2023").
- Build a chronological timeline of events the client describes; each event MUST quote its source snippet.
- documentsPresent: list the keys of documents the client says they have already provided or attached. If unsure, omit.
- summary: 1-2 neutral sentences describing the matter. No advice, opinions, or predictions.

Fields to extract:
${fieldSpec}

Documents the firm expects:
${docSpec}`;

  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      summary: { type: "string" },
      clientName: { type: "string" },
      clientEmail: { type: "string" },
      fields: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            key: { type: "string" },
            value: { type: "string" },
            present: { type: "boolean" },
            source: { type: "string" },
          },
          required: ["key", "value", "present", "source"],
        },
      },
      timeline: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            date: { type: "string" },
            description: { type: "string" },
            source: { type: "string" },
          },
          required: ["date", "description", "source"],
        },
      },
      documentsPresent: { type: "array", items: { type: "string" } },
    },
    required: ["summary", "clientName", "clientEmail", "fields", "timeline", "documentsPresent"],
  };

  const { data, costCents } = await jsonCall<ExtractOut>({
    system,
    user: submission,
    schema,
    maxTokens: 3072,
  });
  return { out: data, costCents };
}

/** Stage 5 — draft a follow-up email requesting exactly the missing items. */
async function draft(
  rubric: Rubric,
  clientName: string,
  gaps: Gap[],
): Promise<{ out: DraftOut; costCents: number }> {
  const missing = gaps
    .map((g) => {
      const field = rubric.fields.find((f) => f.key === g.key);
      const opts = field?.options?.length ? ` — options: ${field.options.join(", ")}` : "";
      return `- ${g.label}${opts}`;
    })
    .join("\n");

  const system = `You write a short, warm follow-up email as a real person at a small ${rubric.vertical || "professional"} firm, for a "${rubric.name}" enquiry. You're simply asking the client for the few things still needed — nothing more.

VOICE — this matters:
- Sound like a helpful human, never a corporate form letter.
- NEVER use: "we require the following information", "at your earliest convenience", "thank you for your cooperation", "please be advised", "your matter", or a bullet list for a single item.
- If ONE thing is missing, just ask for it in a natural sentence. If a field has options, weave them in so it's easy to answer (e.g. "could you let me know whether it's a house, apartment, townhouse, or land?").
- If a few things are missing, ask for them in a short, friendly way (a brief line, or a tidy short list only if there are several).
- Greet the client by first name if provided. One line of warm context, then the ask, then a brief friendly closing line.
- No advice, opinions, or timelines. Don't invent facts. Plain text only.
- Do NOT add a sign-off, closing salutation, or signature (no "Kind regards", no name) — the firm's own signature is appended automatically.`;

  const user = `Client's first name: ${clientName ? clientName.split(" ")[0] : "(not provided)"}
Still needed from the client:
${missing}`;

  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      subject: { type: "string" },
      body: { type: "string" },
    },
    required: ["subject", "body"],
  };

  const { data, costCents } = await jsonCall<DraftOut>({
    system,
    user,
    schema,
    maxTokens: 1024,
  });
  return { out: data, costCents };
}

/**
 * Draft a follow-up CHASE for a matter that's gone quiet. `priorChases` = how many
 * chases have already gone out: 0 → "just following up on my previous email"; >=1
 * → acknowledge we've already asked ("just checking in — we're still waiting on…").
 * Aware of the history so it never robotically repeats. No sign-off (appended).
 */
export async function chaseDraft(
  rubric: Rubric,
  clientName: string,
  gaps: Gap[],
  priorChases: number,
): Promise<DraftOut> {
  const missing = gaps
    .map((g) => {
      const field = rubric.fields.find((f) => f.key === g.key);
      const opts = field?.options?.length ? ` — options: ${field.options.join(", ")}` : "";
      return `- ${g.label}${opts}`;
    })
    .join("\n");

  if (!isConfigured()) {
    const first = priorChases === 0;
    const items = gaps.map((g) => `  • ${g.label}`).join("\n");
    const opener = first
      ? "Just following up on my previous email"
      : "Just checking in — we're still waiting on the items below";
    return {
      subject: first ? "Following up — a few details needed" : "Still waiting on a few details",
      body: `Hi${clientName ? " " + clientName.split(" ")[0] : ""},\n\n${opener}. When you have a moment, could you please send:\n\n${items}\n\nOnce we have these we can move forward.\n\n[Draft generated in demo mode — set ANTHROPIC_API_KEY for live drafting.]`,
    };
  }

  const tone =
    priorChases === 0
      ? "This is a gentle nudge on a previous email that hasn't been answered yet. Warmly check back in and ask again for what's still needed."
      : "This is a REPEAT nudge — you've asked before and are still waiting. Acknowledge that kindly ('just checking in', 'still happy to help once you have a moment'). Keep it brief, warm, and never pushy.";

  const system = `You write a short, warm follow-up as a real person at a small ${rubric.vertical || "professional"} firm, chasing the few things still needed for a "${rubric.name}" enquiry.
${tone}

VOICE: sound human, not a form letter. NEVER use "we require the following information", "at your earliest convenience", "thank you for your cooperation", or "your matter". If one thing is missing, ask for it in a natural sentence (weave in any options so it's easy to answer). Greet by first name if provided. No advice, opinions, or timelines. Plain text. Do NOT add a sign-off/salutation/signature (the firm's signature is appended automatically).`;

  const user = `Client's first name: ${clientName ? clientName.split(" ")[0] : "(not provided)"}
Still needed from the client:
${missing}`;

  const schema = {
    type: "object",
    additionalProperties: false,
    properties: { subject: { type: "string" }, body: { type: "string" } },
    required: ["subject", "body"],
  };

  const { data } = await jsonCall<DraftOut>({ system, user, schema, maxTokens: 1024 });
  return data;
}

/**
 * Extract → normalise → gaps → readiness → draft, against a KNOWN rubric (post
 * classification). Shared by the full pipeline and by re-scoring a matter after a
 * client reply.
 */
async function buildResult(
  submission: string,
  rubric: Rubric,
  opts: {
    classificationConfidence: number;
    costBefore: number;
    fallbackName?: string | null;
    fallbackEmail?: string | null;
  },
): Promise<PipelineResult> {
  let costCents = opts.costBefore;

  const { out: ext, costCents: c2 } = await extract(submission, rubric);
  costCents += c2;

  // Normalise extracted fields against the rubric (ignore stray keys, fill missing).
  const rawByKey = new Map(ext.fields.map((f) => [f.key, f]));
  const fields: ExtractedField[] = rubric.fields.map((rf) => {
    const raw = rawByKey.get(rf.key);
    const present = Boolean(raw?.present && raw.value.trim());
    return {
      key: rf.key,
      label: rf.label,
      value: present ? raw!.value.trim() : null,
      present,
      source: present && raw!.source.trim() ? raw!.source.trim() : null,
    };
  });

  const validDocs = new Set(rubric.documents.map((d) => d.key));
  const documentsPresent = ext.documentsPresent.filter((k) => validDocs.has(k));

  const gaps = computeGaps(rubric, fields, documentsPresent);
  const readiness = computeReadiness(rubric, gaps);

  const clientName = ext.clientName?.trim() || opts.fallbackName || null;
  const clientEmail = ext.clientEmail?.trim() || opts.fallbackEmail || null;

  let draftEmail: DraftEmail | null = null;
  if (gaps.length > 0) {
    const { out: d, costCents: c3 } = await draft(rubric, clientName ?? "", gaps);
    costCents += c3;
    draftEmail = { to: clientEmail, subject: d.subject, body: d.body };
  }

  return {
    rubricId: rubric.id,
    rubricName: rubric.name,
    vertical: rubric.vertical,
    classificationConfidence: opts.classificationConfidence,
    clientName,
    clientEmail,
    summary: ext.summary,
    fields,
    timeline: ext.timeline.filter((t) => t.description?.trim()),
    documentsPresent,
    gaps,
    readiness,
    draftEmail,
    costCents,
    mocked: false,
  };
}

/**
 * Keyless migration augmentation (P1–P5c). The visible classifier (P5c) routes: a clean
 * single visa cue → that book; a weak/mixed/absent cue (incl. a purchase-shaped email) →
 * UNROUTED (no book assumed, gaps wait); no immigration OR purchase signal → left as a
 * normal matter, untouched. On a routed matter the deterministic party-splitter runs
 * against the ROUTED book's stream (a Move re-runs this with a forced stream). The model
 * path stays unwired this pass (keyless only).
 */
/** The applicant's own email, never the employer/HR contact ("HR contact is …, priya@…"
 *  must not become the chase recipient). Null when only an employer-side email appears. */
function applicantEmail(submission: string): string | null {
  for (const sent of submission.split(/(?<=[.!?])\s+|\n+/)) {
    const em = sent.match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0];
    if (!em) continue;
    if (/\b(HR|human resources|recruiter|employer|hiring|manager|contact is|reach (?:us|the office))\b/i.test(sent)) continue;
    return em;
  }
  return null;
}

/** Neutral summary for an immigration matter with no book chosen yet. */
const UNROUTED_MIG_SUMMARY = "Immigration enquiry — pick a visa book to prepare this file.";

/**
 * Scrub the keyless mock's conveyancing-era identity off an immigration result so no
 * surface (matter list, lead card, detail header) shows "Demo-mode intake" or a leftover
 * "Spousal Visa Application" book. The migration view owns people, dates and gaps; the
 * mock's flat `fields`/`timeline`/`documentsPresent` are noise beside it.
 */
function scrubMockIdentity(r: PipelineResult, rubricName: string, summary?: string): PipelineResult {
  return {
    ...r,
    mocked: false,
    fields: [],
    timeline: [],
    documentsPresent: [],
    rubricName,
    ...(summary ? { summary } : {}),
  };
}

/**
 * The "routed because …" readout — the actual reason, built from the extracted profile, not
 * a bare repeat of the book name. "names an NZ-citizen partner as sponsor" beats "Partner".
 */
function routingCue(stream: MigrationProfile["stream"], migration: MigrationProfile, fallback: string): string {
  switch (stream) {
    case "partner": {
      const s = migration.sponsor;
      if (s?.status === "nz_citizen") return "names an NZ-citizen partner as the sponsor";
      if (s?.status === "resident") return "names an NZ-resident partner as the sponsor";
      if (s) return `names a partner (${s.fullName}) as the sponsor`;
      return "a Partner-of-a-New-Zealander application";
    }
    case "aewv":
      return migration.employer ? `an accredited-employer job with ${migration.employer.legalName}` : "an accredited-employer (AEWV) application";
    case "student":
      return "a student visa / confirmation of enrolment";
    case "visitor":
      return migration.sponsor ? `a visitor visa, ${migration.sponsor.fullName} sponsoring family` : "a visitor visa application";
    case "resident":
      return "a residence application";
    default:
      return fallback;
  }
}

export async function augmentWithMigration(
  submission: string,
  result: PipelineResult,
  forceStream?: MigrationProfile["stream"],
  immigrationFirm?: boolean,
): Promise<PipelineResult> {
  const routing = forceStream ? ({ status: "routed", stream: forceStream, cue: "moved by you" } as const) : classifyMigration(submission);
  if (!routing) {
    // No visa/purchase signal. On an immigration firm nothing falls to the leftover
    // Legal/conveyancing model book — surface Unrouted so counsel picks a book.
    if (immigrationFirm)
      return scrubMockIdentity(
        { ...result, migration: null, migrationRouting: { status: "unrouted", reason: "no visa stream detected — pick a book" } },
        "Immigration",
        UNROUTED_MIG_SUMMARY,
      );
    return result; // non-immigration firm → normal matter, no banner
  }
  // A pure Unrouted (mixed / purchase / no signal) — no clear stream to extract for, so
  // no profile. Kill any mock chase so no wrong "spousal shopping list" goes out.
  if (routing.status === "unrouted") {
    const base: PipelineResult = { ...result, migration: null, draftEmail: null, migrationRouting: { status: "unrouted", reason: routing.reason } };
    return immigrationFirm ? scrubMockIdentity(base, "Immigration", UNROUTED_MIG_SUMMARY) : base;
  }

  // Extract the parties even for an unsupported stream, so the PERSON still shows.
  // Keyed → guarded Haiku (any phrasing, with bars + fallback). Keyless → deterministic.
  const ex = isConfigured()
    ? await extractMigrationGuarded(submission, routing.stream)
    : extractMigration(submission, routing.stream);
  if (ex.profile.applicants.length === 0) {
    return scrubMockIdentity(
      { ...result, migration: null, draftEmail: null, migrationRouting: { status: "unrouted", reason: "no applicant identified" } },
      "Immigration",
      UNROUTED_MIG_SUMMARY,
    );
  }
  const migration: MigrationProfile = { ...ex.profile, stream: routing.stream };
  const principalNow = principalApplicant(migration);
  const clientNameNow = principalNow ? principalNow.fullName : result.clientName;

  // Only Partner / AEWV / Student have a book. An unsupported stream (resident, visitor)
  // keeps its PEOPLE + an Unrouted "pick a book" banner — but NO gaps and NO chase (never
  // an empty book + green "ready", never a Partner shopping list).
  const book = getBook(routing.stream);
  if (!book) {
    return scrubMockIdentity(
      {
        ...result,
        migration,
        clientName: clientNameNow,
        gaps: [],
        draftEmail: null,
        summary: `${STREAM_LABEL[routing.stream]} — no supported book yet to prepare this file.`,
        migrationRouting: { status: "unrouted", reason: `${STREAM_LABEL[routing.stream]} isn't a supported book yet` },
      },
      STREAM_LABEL[routing.stream],
    );
  }

  // Book gaps now carry the text flags + INZ checks (see buildMigrationGaps), so the stored
  // gaps match exactly what the matter page and Matters queue recompute later.
  const gaps = buildMigrationGaps(book, migration, submission).gaps;
  // Stream language only (no demo / "Spousal Visa" copy).
  const streamLabel = STREAM_LABEL[routing.stream];
  const n = migration.applicants.length;
  const summary = `${streamLabel}${n ? ` — ${n} applicant${n > 1 ? "s" : ""}` : ""}${migration.sponsor ? `, sponsor ${migration.sponsor.fullName}` : ""}.`;
  // Greet the writer: the sponsor on a sponsor-led visitor matter (Mei), else the principal.
  const writer = routing.stream === "visitor" && migration.sponsor ? migration.sponsor.fullName : principalApplicant(migration)?.fullName ?? null;
  const chase = buildMigrationChase(migration, gaps, { originalSubject: result.emailThread?.subject ?? null, streamLabel, greetName: writer ? writer.trim().split(/\s+/)[0] : undefined });
  // A draft is only worth sending when DOCUMENTS are outstanding — field flags are adviser
  // notes and never form a client chase on their own.
  const hasDocGaps = gaps.some((g) => g.kind === "document");
  const draftEmail = hasDocGaps ? { to: result.clientEmail, subject: chase.subject, body: chase.body } : null;
  const migrationRouting = { status: "routed" as const, streamDetail: migration.streamDetail ?? routing.stream, cue: routingCue(routing.stream, migration, routing.cue) };
  // Attribute the matter to the PRINCIPAL (so Clients/notifications name the person),
  // and capture a stated contact email so the client record upserts on ingest.
  const principal = principalApplicant(migration);
  // Visitor matters are named after the sponsor (the writer), not the first parent.
  const sponsorLed = routing.stream === "visitor" && migration.sponsor;
  const clientName = sponsorLed ? migration.sponsor!.fullName : principal ? principal.fullName : result.clientName;
  // The chase goes to the APPLICANT, never the employer/HR contact; null → counsel sends
  // it from their own mail client rather than to the wrong inbox.
  const clientEmail = applicantEmail(submission) ?? null;
  return scrubMockIdentity(
    { ...result, migration, gaps, summary, draftEmail: draftEmail ? { ...draftEmail, to: clientEmail } : null, migrationRouting, clientName, clientEmail },
    STREAM_LABEL[routing.stream],
    summary,
  );
}

/** Run the full pipeline for one submission against the given rubric set. */
export async function runPipeline(
  submission: string,
  rubrics: Rubric[] = SEED_RUBRICS,
  immigrationFirm = false,
): Promise<PipelineResult> {
  const activeRubrics = rubrics.length > 0 ? rubrics : SEED_RUBRICS;

  // Any immigration-relevant enquiry (routed OR unrouted — a visa/purchase signal)
  // runs the DETERMINISTIC engine in every environment, so keyed production shows the
  // migration surface (file, or the Unrouted "pick a book" banner) and a work-visa
  // email is never eaten by the Legal/conveyancing model book. On an IMMIGRATION firm,
  // EVERY enquiry goes deterministic — the leftover Legal/conveyancing books are
  // unreachable; anything without a stream lands on Unrouted, not a Legal matter.
  if (immigrationFirm || classifyMigration(submission) || !isConfigured()) {
    return await augmentWithMigration(submission, runMockPipeline(submission, activeRubrics), undefined, immigrationFirm);
  }

  const { out: cls, costCents: c1 } = await classify(submission, activeRubrics);
  const rubric = activeRubrics.find((r) => r.id === cls.rubricId) ?? activeRubrics[0];

  return buildResult(submission, rubric, {
    classificationConfidence: cls.confidence,
    costBefore: c1,
    fallbackName: cls.clientName?.trim() || null,
    fallbackEmail: cls.clientEmail?.trim() || null,
  });
}

/**
 * Re-score a matter against its existing rubric (no re-classification) — used when
 * a client reply is folded in and readiness may have climbed.
 */
export async function rescoreWithRubric(
  submission: string,
  rubric: Rubric,
  immigrationFirm = false,
): Promise<PipelineResult> {
  if (immigrationFirm || classifyMigration(submission) || !isConfigured())
    return await augmentWithMigration(submission, runMockPipeline(submission, [rubric]), undefined, immigrationFirm);
  return buildResult(submission, rubric, { classificationConfidence: 1, costBefore: 0 });
}
