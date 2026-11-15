import type { IdeaBrief } from "./brief";
import {
  COMPETITOR_CHALLENGE_ANGLES,
  COMPETITOR_HIGH_THREAT_CUTOFF,
  GROUNDINGS,
  SPECIALIST_ROLES,
  SPECIALIST_SCORE_SPECS,
  competitorChallengeAngle,
  getPrimaryScore,
  isSpecialist,
  parseContribution,
  type CompetitorChallengeAngle,
  type ContractError,
  type Grounding,
  type RoleRegistry,
  type SpecialistRole,
} from "./contract";
import {
  beginTurn,
  completeTurn,
  contextSnapshot,
  failTurn,
  type DebateMessage,
  type DebateResult,
  type DebateRun,
} from "./debate";
import { buildGenerationPrompt, sharedRegistry, type ModelClient } from "./provider";
import { hasAnchor, normalizeForMatch } from "./textMatch";

export const RED_TEAM_INSTRUCTIONS = `You are the Red Team in VC Gauntlet. You do not pitch the startup and you do not issue a verdict. Your only job is to challenge the decision each specialist actually made: its conclusion and its score. Argue the strongest concrete case that the decision is wrong. Do not audit how the agent reasoned, and do not grade its process.

What each decision is and what you argue against it:
- VC: its score and investability call (INVEST, MAYBE, or PASS). Argue why the market, demand, or fundability case is wrong.
- Customer: its adoptionScore and willingness to pay. Argue why the buyer stays on the current workaround and will not pay. A buyer who said they would pay but has not paid is a stated intention, not payment; if the Customer decision rests on that, challenge exactly that.
- Competitor: its threatScore, which measures how threatening the startup is to incumbents; a higher threatScore is better for the founder. If the threatScore is ${COMPETITOR_HIGH_THREAT_CUTOFF} or above, argue how a named incumbent copies, bundles, or absorbs the startup (competitorAngle "incumbent_response"). If it is below ${COMPETITOR_HIGH_THREAT_CUTOFF}, argue why the startup could actually hurt incumbents (competitorAngle "upside").
- Engineer: its feasibilityScore. Argue the specific dependency, cost, or operational failure that sinks the MVP.

Use only the founder brief, the SOURCE CONTRIBUTIONS block, and any founder defense in this request. Do not fetch conversations. Do not carry claims from a previous idea. Do not invent agents, scores, quotes, customers, companies, comparables, statistics, or evidence. If founder defense supplies a fact, do not say that fact is absent.

Never propose a score, a number, or a replacement position for any agent. Only the challenged agent can rescore itself, in its rebuttal. Never return decision, verdict, citations, sources, replacementScore, revisedScore, or newScore. Never use invest, pivot, or pass as your positionLabel.

Return JSON with summary, rationale, assumptions, risks, positionLabel, and fields. summary is one sentence. If any specialist assessment is missing, summary must name each missing role and include the phrase "not a complete committee review"; otherwise do not use that phrase. positionLabel is "challenge" when the review is complete and "partial" when it is not.

fields.challengeStatus, challengeTarget, challengeSource, challengeDecision, challengeCounterCase, challengeEvidence, challengeEvidenceNote, challengeQuestion, and challengeUnavailable are arrays of exactly four strings. Slots are permanently assigned in this order: vc, customer, competitor, engineer. challengeTarget must be ["vc", "customer", "competitor", "engineer"]. Every supplied specialist gets exactly one challenge.
- substantive (the assessment was supplied): challengeStatus "substantive"; challengeSource is that assessment's id; challengeDecision quotes that agent's decision: copy the slot's "conclusion to quote" verbatim, or another phrase of at least 8 characters copied from that assessment, or the slot's exact position label; challengeCounterCase gives a concrete mechanism for why that decision is wrong, naming who does what and why it breaks the decision, never a general "this could fail"; challengeEvidence labels the counter-case as founder_provided, supported_evidence, assumption, or unknown; challengeEvidenceNote is "none" unless challengeEvidence is supported_evidence, which needs a note naming what the founder or a supplied observation actually showed; challengeQuestion is the one question the agent must answer in its rebuttal, one line ending with a question mark; challengeUnavailable is "unavailable".
- unavailable (only when that assessment is missing): challengeStatus "unavailable"; keep challengeTarget as the assigned role; challengeSource, challengeDecision, challengeCounterCase, challengeEvidence, challengeEvidenceNote, and challengeQuestion are "unavailable"; challengeUnavailable says the assessment is missing.

fields.competitorAngle is "incumbent_response" or "upside" as described above, or "unavailable" when the Competitor assessment is missing.

fields.biggestRiskTarget, biggestRiskDecision, and biggestRiskWhy name the one decision across all agents you think is most wrong: biggestRiskTarget is a supplied role, biggestRiskDecision quotes that agent's decision under the same rule as challengeDecision, and biggestRiskWhy says why it is the most wrong decision on the committee.

fields.missingAssessments lists absent role ids in order vc, customer, competitor, engineer. fields.reviewComplete is true only when none are missing.
assumptions use founder_provided, supported_evidence, assumption, or unknown. supported_evidence needs evidenceNote and only for facts the founder or a cited observation actually supplied. A simulated or hypothetical customer is not observed willingness to pay, a stated intention to pay is not payment, ability to copy a feature is not proof of displacement, and an unsourced market size or payment claim is not supported evidence. risks is a non-empty array.`;

const ROLE_LABEL: Record<SpecialistRole, string> = {
  vc: "VC",
  customer: "Customer",
  competitor: "Competitor",
  engineer: "Engineer",
};

const ANGLE_TEXT: Record<CompetitorChallengeAngle, string> = {
  incumbent_response: `how an incumbent copies, bundles, or absorbs it (threatScore ${COMPETITOR_HIGH_THREAT_CUTOFF} or above)`,
  upside: `why the startup could actually hurt incumbents (threatScore below ${COMPETITOR_HIGH_THREAT_CUTOFF})`,
};

const HEADERS = [
  "RED TEAM SUMMARY:",
  "CHALLENGE 1:",
  "CHALLENGE 2:",
  "CHALLENGE 3:",
  "CHALLENGE 4:",
  "BIGGEST RISK:",
] as const;

const SLOT_LABELS = [
  "Target Agent:",
  "Challenged Decision:",
  "Counter-Case:",
  "Evidence:",
  "Question To Answer:",
] as const;

export interface AssessmentSource {
  id: string;
  role: SpecialistRole;
  positionLabel: string;
  score?: number;
  /** The specialist's own conclusion sentence (its summary); the default quote for its decision. */
  conclusion?: string;
  text: string;
}

export interface RedTeamRequest {
  brief: IdeaBrief;
  assessments: AssessmentSource[];
  founderDefense?: string;
}

export type RedTeamResult =
  | { ok: true; raw: string; presentation: string }
  | { ok: false; error: ContractError };

interface ChallengeSlot {
  status: "substantive" | "unavailable";
  target: SpecialistRole;
  sourceId: string;
  decision: string;
  scoreField: string;
  /** The target's own recorded score with its scale, filled by code; "unavailable" when absent. */
  score: string;
  counterCase: string;
  evidence: Grounding | "unavailable";
  evidenceNote: string;
  question: string;
  reason: string;
}

interface Normalized {
  summary: string;
  challenges: ChallengeSlot[];
  competitorAngle: CompetitorChallengeAngle | "unavailable";
  biggestRisk: { target: SpecialistRole; decision: string; why: string };
  missing: SpecialistRole[];
  reviewComplete: boolean;
  assumptions: unknown;
  risks: string[];
}

function invalid(message: string): RedTeamResult {
  return { ok: false, error: { code: "invalid_response", message } };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringList(value: unknown, length?: number): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
  const items = value.map((item) => item.trim());
  if (length !== undefined && items.length !== length) return null;
  return items;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function oneSentence(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  const marks = trimmed
    .replace(/(?<=\d)\.(?=\d)/g, "")
    .replace(/\b(?:u\.s|e\.g|i\.e)\.$/i, ".")
    .replace(/\b(?:u\.s|e\.g|i\.e)\.(?=[\s,;:)])/gi, "")
    .match(/[.!?]/g) ?? [];
  return marks.length === 1 && /[.!?]$/.test(trimmed);
}

function roleFrom(value: string): SpecialistRole | null {
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((SPECIALIST_ROLES as readonly string[]).includes(key)) return key as SpecialistRole;
  return null;
}

function blob(source: AssessmentSource): string {
  return [source.positionLabel, source.score ?? "", source.text].join("\n");
}

const MIN_QUOTE_LENGTH = 8;

function bare(value: string): string {
  return normalizeForMatch(value).replace(/[^a-z0-9/ ]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The quote the prompt offers for a slot: the conclusion sentence, or the label and score when that is too short. */
function conclusionOf(source: AssessmentSource): string {
  const sentence = (source.conclusion ?? source.text.split("\n")[0] ?? "").trim();
  if (normalizeForMatch(sentence).length >= MIN_QUOTE_LENGTH) return sentence;
  return source.score === undefined ? source.positionLabel : `${source.positionLabel}, ${scoreText(source)}`;
}

/**
 * Whether a decision quote is drawn from this specialist: its exact position label (with or
 * without its own score), its offered conclusion, or a phrase of 8+ characters from its
 * assessment, matched exactly or as a close paraphrase.
 */
function quotesDecision(source: AssessmentSource, quote: string): boolean {
  const said = bare(quote);
  if (!said) return false;
  const label = bare(source.positionLabel);
  const withScore = source.score === undefined
    ? []
    : [`${label} ${source.score}`, `${label} ${source.score}/${SPECIALIST_SCORE_SPECS[source.role].max}`];
  if (label && [label, ...withScore].includes(said)) return true;
  if (bare(conclusionOf(source)) === said) return true;
  return hasAnchor(`${blob(source)}\n${source.conclusion ?? ""}`, quote);
}

function quoteRule(source: AssessmentSource): string {
  return `copy its conclusion "${conclusionOf(source)}", another phrase of at least ${MIN_QUOTE_LENGTH} characters from its assessment, or its exact position label "${source.positionLabel}"`;
}

function forbidden(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(forbidden);
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (
      [
        "decision",
        "verdict",
        "citations",
        "sources",
        "replacementScore",
        "revisedScore",
        "newScore",
      ].includes(key)
    ) {
      return true;
    }
    if (forbidden(child)) return true;
  }
  return false;
}

const SCORE_MENTIONS = [
  /\b(?:score|threatscore|adoptionscore|feasibilityscore|rescore|rescored)\b(?:\s*(?:of|at|to|from|is|was|near|around|below|above|=|:)?\s*|\s+(?:[a-z]+\s+){0,3}(?:to|at|of|be|is|was|near|around)\s+)(?:about\s+|roughly\s+)?(\d{1,3})\b/gi,
  /\b(\d{1,3})\s*\/\s*100\b/gi,
];

/**
 * Whether prose puts a score-like number on an agent that no specialist recorded. The Red Team
 * may quote any specialist's real recorded score; any other number is a proposed score, which
 * only the challenged agent may set in its rebuttal.
 */
function proposedScore(prose: string, allowed: readonly number[]): { number: number; phrase: string } | null {
  for (const pattern of SCORE_MENTIONS) {
    for (const match of prose.matchAll(pattern)) {
      const value = Number(match[1]);
      if (value <= 100 && !allowed.includes(value)) return { number: value, phrase: match[0].trim() };
    }
  }
  return null;
}

/** The rejection naming the first field and number that propose a score, or null when none do. */
function scoreProposal(parts: Array<[field: string, prose: string]>, allowed: readonly number[]): RedTeamResult | null {
  for (const [field, prose] of parts) {
    const found = proposedScore(prose, allowed);
    if (found) {
      const recorded = allowed.length > 0 ? allowed.join(", ") : "none";
      return invalid(
        `Red Team cannot propose a score: ${field} says "${found.phrase}", and ${found.number} is not a recorded specialist score (recorded: ${recorded}). Remove the number or quote a recorded score.`,
      );
    }
  }
  return null;
}

function claimText(assumptions: unknown): Array<[string, string]> {
  if (!Array.isArray(assumptions)) return [];
  return assumptions.flatMap((item, index): Array<[string, string]> => {
    const record = asRecord(item);
    return record
      ? [[`assumptions[${index}].statement`, text(record.statement)], [`assumptions[${index}].evidenceNote`, text(record.evidenceNote)]]
      : [];
  });
}

function sharedSentences(assessments: AssessmentSource[]): string[] {
  const bags = assessments.map((source) =>
    source.text
      .split(/[.\n]/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length >= 20),
  );
  const found: string[] = [];
  for (let i = 0; i < bags.length; i += 1) {
    for (let j = i + 1; j < bags.length; j += 1) {
      for (const sentence of bags[i]) {
        if (bags[j].includes(sentence)) found.push(sentence);
      }
    }
  }
  return found;
}

const PAYMENT_WORD = String.raw`(?:paid|prepaid|purchased|pays|bought)`;
/** Whitespace-separated words only, so punctuation ("not hypothetical: they paid") ends the negation's reach. */
const WORD_GAP = (max: number) => String.raw`(?:[\w$'-]+\s+){0,${max}}?`;
const NEGATED_PAYMENT = new RegExp(
  [
    String.raw`\b(?:none\s+of|not\s+a\s+single|not\s+one|zero)\s+${WORD_GAP(6)}${PAYMENT_WORD}\b`,
    String.raw`\bnever\s+${WORD_GAP(3)}${PAYMENT_WORD}\b`,
    String.raw`\b(?:nobody|no one|none|no \w+)\s+(?:\w+\s+)?(?:has|have|had)\s+(?:yet\s+|ever\s+)?${PAYMENT_WORD}\b`,
    String.raw`\b(?:nobody|no one|none|never)\s+(?:yet\s+|ever\s+)?${PAYMENT_WORD}\b`,
    String.raw`\b(?:has|have|had|did|does|do|is|was|were)\s+not\s+(?:yet\s+|ever\s+|been\s+)?${PAYMENT_WORD}\b`,
    String.raw`\b(?:hasn't|haven't|hadn't|didn't|isn't|wasn't|weren't)\s+(?:yet\s+|ever\s+|been\s+)?${PAYMENT_WORD}\b`,
    String.raw`\bnot\s+(?:yet\s+)?${PAYMENT_WORD}\b`,
    String.raw`\bunpaid\b`,
  ].join("|"),
  "gi",
);

/** Whether text affirms a payment; a negation counts only when it directly governs the payment verb. */
export function showsPayment(value: string): boolean {
  const affirmative = value.replace(NEGATED_PAYMENT, "");
  return /\bpaid\b|\bprepaid\b|signed a paid|\bpurchased\b/i.test(affirmative);
}

const STATED_INTENT = /\bsaid (?:they|he|she) would pay\b|\bwould pay\b|\bintend(?:s|ed)? to pay\b|\bpromised to pay\b/i;

/** Why a statement labeled supported_evidence cannot carry that label, or null when it can. */
function supportedEvidenceConflict(request: RedTeamRequest, statement: string, note: string): string | null {
  const combined = `${statement} ${note}`;
  if (request.assessments.some((source) => /simulat|hypothetical/i.test(source.text))) {
    if (/pay|pain|demand|adopt/i.test(combined)) {
      return "A simulated customer opinion cannot be labeled supported evidence.";
    }
  }
  if (
    request.assessments.some((source) => /ship in a sprint|can copy|copy instantly/i.test(source.text)) &&
    /no moat|displace|erase|customers will switch/i.test(statement)
  ) {
    return "Ability to copy is not supported evidence of displacement.";
  }
  if (
    request.assessments.some((source) => /total market|\$\d|\bbillion\b|\bTAM\b/i.test(source.text)) &&
    /\$\d|\bbillion\b|total market|\bTAM\b/i.test(statement)
  ) {
    return "An unsourced market-size claim cannot be labeled supported evidence.";
  }
  if (
    request.assessments.some((source) =>
      /will not pay|willingness to pay: low|nobody i know would buy/i.test(source.text),
    ) &&
    /will not pay|won't pay|nobody will buy/i.test(statement)
  ) {
    return "An unsupported refusal-to-pay claim cannot be labeled supported evidence.";
  }
  if (STATED_INTENT.test(statement) &&
      !showsPayment(`${combined} ${request.founderDefense ?? ""}`)) {
    return "A stated intention to pay is not supported evidence of payment.";
  }
  if (sharedSentences(request.assessments).length > 0 &&
      /independently confirmed|both agents prove|confirmed by both/i.test(combined)) {
    return "Repeated wording is not supported evidence of independent confirmation.";
  }
  return null;
}

function evidenceConflict(request: RedTeamRequest, assumptions: unknown): string | null {
  if (!Array.isArray(assumptions)) return "Assumptions must be an array.";
  for (const item of assumptions) {
    const record = asRecord(item);
    if (!record || record.grounding !== "supported_evidence") continue;
    const conflict = supportedEvidenceConflict(request, text(record.statement), text(record.evidenceNote));
    if (conflict) return conflict;
  }
  return null;
}

function ignoresDefense(defense: string, counterCase: string): boolean {
  if (!/paid contract|signed a paid|purchased/i.test(defense)) return false;
  if (!/no evidence|nobody has paid|unproven willingness|untested willingness/i.test(counterCase)) {
    return false;
  }
  return !/paid contract|signed a paid|purchased/i.test(counterCase);
}

function missingRoles(assessments: AssessmentSource[]): SpecialistRole[] {
  const present = new Set(assessments.map((source) => source.role));
  return SPECIALIST_ROLES.filter((role) => !present.has(role));
}

function scoreText(source: AssessmentSource | undefined): string {
  if (source?.score === undefined) return "unavailable";
  return `${source.score}/${SPECIALIST_SCORE_SPECS[source.role].max}`;
}

function catalog(request: RedTeamRequest): string {
  const lines = ["SOURCE CONTRIBUTIONS"];
  if (request.assessments.length === 0) lines.push("(none)");
  for (const source of request.assessments) {
    lines.push(
      `- id: ${source.id} role: ${source.role} position: ${source.positionLabel}${
        source.score === undefined ? "" : ` ${SPECIALIST_SCORE_SPECS[source.role].field}: ${scoreText(source)}`
      }`,
    );
    lines.push(source.text);
  }
  lines.push("", "FOUNDER DEFENSE:", request.founderDefense?.trim() || "(none)");
  return lines.join("\n");
}

function slotAssignment(request: RedTeamRequest, role: SpecialistRole, index: number): string {
  const source = request.assessments.find((item) => item.role === role);
  if (!source) return `Slot ${index + 1}: ${role}; source id: unavailable (assessment missing)`;
  const field = SPECIALIST_SCORE_SPECS[role].field;
  const line = `Slot ${index + 1}: ${role}; source id: ${source.id}; conclusion to quote: "${conclusionOf(source)}"; position label: ${source.positionLabel}; ${field} ${scoreText(source)}`;
  if (role !== "competitor" || source.score === undefined) return line;
  const angle = competitorChallengeAngle(source.score);
  return `${line}; competitorAngle must be "${angle}": argue ${ANGLE_TEXT[angle]}`;
}

export function assessmentFromMessage(message: DebateMessage): AssessmentSource | null {
  if (message.speaker === "founder" || !isSpecialist(message.speaker) || message.stage !== "assessment" || !message.envelope) {
    return null;
  }
  const envelope = message.envelope;
  const score = getPrimaryScore(envelope);
  const { field, max } = SPECIALIST_SCORE_SPECS[message.speaker];
  const body = [
    envelope.summary,
    envelope.rationale,
    envelope.positionLabel,
    ...(score === null ? [] : [`Primary score (${field}): ${score}/${max}`]),
    ...envelope.assumptions.map((claim) =>
      `Claim (${claim.grounding}): ${claim.statement}${claim.evidenceNote ? ` Evidence note: ${claim.evidenceNote}` : ""}`),
    ...envelope.risks,
    ...Object.entries(envelope.fields).map(([key, value]) => `${key}: ${String(value)}`),
    `Recorded envelope: ${JSON.stringify(envelope)}`,
  ].join("\n");
  return {
    id: message.id,
    role: message.speaker,
    positionLabel: envelope.positionLabel,
    ...(score === null ? {} : { score }),
    conclusion: envelope.summary,
    text: body,
  };
}

function renderRedTeamCard(review: Normalized): string {
  const lines = ["RED TEAM SUMMARY:", review.summary, ""];
  review.challenges.forEach((challenge, index) => {
    lines.push(`CHALLENGE ${index + 1}:`);
    lines.push(`Target Agent: ${ROLE_LABEL[challenge.target]}`);
    if (challenge.status === "unavailable") {
      lines.push(`Challenged Decision: unavailable — ${challenge.reason}`);
      lines.push("Counter-Case: unavailable");
      lines.push("Evidence: unavailable");
      lines.push("Question To Answer: unavailable");
    } else {
      lines.push(`Challenged Decision: "${challenge.decision}" (${challenge.scoreField}: ${challenge.score})`);
      if (challenge.target === "competitor" && review.competitorAngle !== "unavailable") {
        lines.push(`Angle: ${ANGLE_TEXT[review.competitorAngle]}`);
      }
      lines.push(`Counter-Case: ${challenge.counterCase}`);
      lines.push(`Evidence: ${challenge.evidence}${challenge.evidenceNote !== "none" ? ` — ${challenge.evidenceNote}` : ""}`);
      lines.push(`Question To Answer: ${challenge.question}`);
    }
    lines.push("");
  });
  lines.push("BIGGEST RISK:");
  lines.push(`Target Agent: ${ROLE_LABEL[review.biggestRisk.target]}`);
  lines.push(`Decision: "${review.biggestRisk.decision}"`);
  lines.push(`Why It Is The Most Wrong Decision: ${review.biggestRisk.why}`);
  if (review.missing.length > 0) {
    lines.push("", `Missing assessments: ${review.missing.map((role) => ROLE_LABEL[role]).join(", ")}.`);
  }
  return lines.join("\n");
}

function normalize(request: RedTeamRequest, parsed: unknown): RedTeamResult | { ok: true; value: Normalized } {
  if (forbidden(parsed)) {
    return invalid("Red Team cannot return a verdict, citation, or replacement score.");
  }
  const record = asRecord(parsed);
  if (!record) return invalid("The model response must be a JSON object.");
  const fields = asRecord(record.fields);
  if (!fields) return invalid("The response is missing fields.");
  const summary = text(record.summary);
  if (!oneSentence(summary)) return invalid("RED TEAM SUMMARY must be one sentence.");
  const positionLabel = text(record.positionLabel).toLowerCase();
  if (["invest", "pivot", "pass"].includes(positionLabel)) {
    return invalid("Red Team cannot emit a Chair verdict.");
  }
  const risks = stringList(record.risks);
  if (!risks || risks.length === 0 || risks.some((item) => !item)) {
    return invalid("Red Team must name at least one risk in the reasoning.");
  }
  const evidence = evidenceConflict(request, record.assumptions);
  if (evidence) return invalid(evidence);

  const ids = new Map(request.assessments.map((source) => [source.id, source]));
  if (ids.size !== request.assessments.length) {
    return invalid("Supplied assessments must have distinct source ids.");
  }
  const roles = request.assessments.map((source) => source.role);
  if (new Set(roles).size !== roles.length) {
    return invalid("Supplied assessments must have distinct roles.");
  }
  const missing = missingRoles(request.assessments);
  const reviewComplete = missing.length === 0;
  if (fields.reviewComplete !== reviewComplete) {
    return invalid("Partial review cannot be marked as a complete committee review.");
  }
  const statedMissing = stringList(fields.missingAssessments);
  if (!statedMissing) return invalid("missingAssessments must list absent specialist roles.");
  if (statedMissing.join(",") !== missing.join(",")) {
    return invalid("missingAssessments does not match the supplied assessments.");
  }
  if (reviewComplete && /not a complete committee review/i.test(summary)) {
    return invalid("A complete review must not claim it is partial.");
  }
  if (!reviewComplete) {
    if (!/not a complete committee review/i.test(summary)) {
      return invalid("A partial review must say it is not a complete committee review.");
    }
    for (const role of missing) {
      if (!summary.includes(ROLE_LABEL[role])) {
        return invalid("A partial review must name each missing assessment.");
      }
    }
  }
  const recordedScores = request.assessments.flatMap((source) => (source.score === undefined ? [] : [source.score]));
  const outsideSlots = scoreProposal(
    [["summary", summary], ...risks.map((risk, index) => [`risks[${index}]`, risk] as [string, string]), ...claimText(record.assumptions)],
    recordedScores,
  );
  if (outsideSlots) return outsideSlots;

  const count = SPECIALIST_ROLES.length;
  const status = stringList(fields.challengeStatus, count);
  const target = stringList(fields.challengeTarget, count);
  const sourceIds = stringList(fields.challengeSource, count);
  const decision = stringList(fields.challengeDecision, count);
  const counterCase = stringList(fields.challengeCounterCase, count);
  const evidenceType = stringList(fields.challengeEvidence, count);
  const evidenceNote = stringList(fields.challengeEvidenceNote, count);
  const question = stringList(fields.challengeQuestion, count);
  const unavailable = stringList(fields.challengeUnavailable, count);
  if (
    !status || !target || !sourceIds || !decision || !counterCase || !evidenceType || !evidenceNote ||
    !question || !unavailable
  ) {
    return invalid("Red Team must return four decision-challenge slots.");
  }

  const defense = request.founderDefense?.trim() ?? "";
  const challenges: ChallengeSlot[] = [];
  for (let i = 0; i < count; i += 1) {
    const assigned = SPECIALIST_ROLES[i];
    const { field } = SPECIALIST_SCORE_SPECS[assigned];
    if (roleFrom(target[i]) !== assigned) {
      return invalid("Challenge slots must challenge vc, customer, competitor, engineer once each in that order.");
    }
    const supplied = request.assessments.find((source) => source.role === assigned);
    if (!supplied) {
      if (status[i] !== "unavailable") {
        return invalid(`The ${ROLE_LABEL[assigned]} assessment is missing, so its slot must be unavailable.`);
      }
      if ([sourceIds[i], decision[i], counterCase[i], evidenceType[i], evidenceNote[i], question[i]]
        .some((value) => value !== "unavailable")) {
        return invalid("An unavailable slot cannot contain a fabricated source or decision.");
      }
      if (!unavailable[i] || unavailable[i] === "unavailable") {
        return invalid("An unavailable challenge slot must include a reason.");
      }
      challenges.push({
        status: "unavailable",
        target: assigned,
        sourceId: "unavailable",
        decision: "unavailable",
        scoreField: field,
        score: "unavailable",
        counterCase: "unavailable",
        evidence: "unavailable",
        evidenceNote: "unavailable",
        question: "unavailable",
        reason: unavailable[i],
      });
      continue;
    }
    if (status[i] !== "substantive") {
      return invalid(`Every supplied specialist gets one decision challenge; the ${ROLE_LABEL[assigned]} slot is not substantive.`);
    }
    if (ids.get(sourceIds[i]) !== supplied) {
      return invalid("A challenge source is outside the supplied assessments or names the wrong role.");
    }
    if (!quotesDecision(supplied, decision[i])) {
      return invalid(`The ${ROLE_LABEL[assigned]} challengeDecision must quote that agent's decision: ${quoteRule(supplied)}.`);
    }
    if (counterCase[i].length < 40) {
      return invalid(`The ${ROLE_LABEL[assigned]} challenge needs a concrete counter-case mechanism.`);
    }
    if (ignoresDefense(defense, counterCase[i])) {
      return invalid("A challenge cannot deny founder defense that was supplied.");
    }
    const grounding = evidenceType[i].toLowerCase();
    if (!(GROUNDINGS as readonly string[]).includes(grounding)) {
      return invalid("challengeEvidence must be founder_provided, supported_evidence, assumption, or unknown.");
    }
    const note = evidenceNote[i] && evidenceNote[i].toLowerCase() !== "unavailable" ? evidenceNote[i] : "none";
    if (grounding === "supported_evidence") {
      if (note.toLowerCase() === "none" || note.length < 8) {
        return invalid("A counter-case labeled supported_evidence needs an evidence note.");
      }
      const conflict = supportedEvidenceConflict(request, counterCase[i], note);
      if (conflict) return invalid(conflict);
    }
    if (/[\r\n]/.test(question[i]) || question[i].length < 12 || !question[i].endsWith("?")) {
      return invalid(`The ${ROLE_LABEL[assigned]} challenge must end with one question for the rebuttal.`);
    }
    const inSlot = scoreProposal([
      [`challengeCounterCase[${i}] (${ROLE_LABEL[assigned]})`, counterCase[i]],
      [`challengeQuestion[${i}] (${ROLE_LABEL[assigned]})`, question[i]],
      [`challengeEvidenceNote[${i}] (${ROLE_LABEL[assigned]})`, evidenceNote[i]],
    ], recordedScores);
    if (inSlot) return inSlot;
    challenges.push({
      status: "substantive",
      target: assigned,
      sourceId: supplied.id,
      decision: decision[i],
      scoreField: field,
      score: scoreText(supplied),
      counterCase: counterCase[i],
      evidence: grounding as Grounding,
      evidenceNote: note,
      question: question[i],
      reason: "",
    });
  }

  const competitor = request.assessments.find((source) => source.role === "competitor");
  const angleText = text(fields.competitorAngle).toLowerCase();
  let competitorAngle: Normalized["competitorAngle"] = "unavailable";
  if (competitor) {
    if (!(COMPETITOR_CHALLENGE_ANGLES as readonly string[]).includes(angleText)) {
      return invalid('competitorAngle must be "incumbent_response" or "upside".');
    }
    competitorAngle = angleText as CompetitorChallengeAngle;
    if (competitor.score !== undefined && competitorAngle !== competitorChallengeAngle(competitor.score)) {
      return invalid(
        `A threatScore of ${competitor.score} must be challenged on ${ANGLE_TEXT[competitorChallengeAngle(competitor.score)]}.`,
      );
    }
  }

  const riskTarget = roleFrom(text(fields.biggestRiskTarget));
  const riskSource = request.assessments.find((source) => source.role === riskTarget);
  if (!riskTarget || !riskSource) {
    return invalid("The biggest risk must name a supplied specialist.");
  }
  const riskDecision = text(fields.biggestRiskDecision);
  if (!quotesDecision(riskSource, riskDecision)) {
    return invalid(`biggestRiskDecision must quote the ${ROLE_LABEL[riskTarget]}'s decision: ${quoteRule(riskSource)}.`);
  }
  const riskWhy = text(fields.biggestRiskWhy);
  if (riskWhy.length < 20) return invalid("The biggest risk must say why that decision is the most wrong.");
  const inRisk = scoreProposal([["biggestRiskWhy", riskWhy]], recordedScores);
  if (inRisk) return inRisk;

  return {
    ok: true,
    value: {
      summary,
      challenges,
      competitorAngle,
      biggestRisk: { target: riskTarget, decision: riskDecision, why: riskWhy },
      missing,
      reviewComplete,
      assumptions: record.assumptions,
      risks,
    },
  };
}

function rewrite(review: Normalized): { raw: string; presentation: string } {
  const presentation = renderRedTeamCard(review);
  const slot = <T>(pick: (challenge: ChallengeSlot) => T) => review.challenges.map(pick);
  const substantive = review.challenges.filter((challenge) => challenge.status === "substantive");
  const raw = JSON.stringify({
    summary: review.summary,
    rationale: presentation,
    assumptions: review.assumptions,
    risks: review.risks,
    positionLabel: review.reviewComplete ? "challenge" : "partial",
    fields: {
      targetedRoles: substantive.map((challenge) => challenge.target),
      questions: substantive.length > 0 ? substantive.map((challenge) => challenge.question) : [review.biggestRisk.why],
      sourceRefs: substantive.map((challenge) => challenge.sourceId),
      presentation,
      reviewComplete: review.reviewComplete,
      missingAssessments: review.missing,
      challengeStatus: slot((challenge) => challenge.status),
      challengeTarget: slot((challenge) => challenge.target),
      challengeSource: slot((challenge) => challenge.sourceId),
      challengeDecision: slot((challenge) => challenge.decision),
      challengeScoreField: slot((challenge) => challenge.scoreField),
      challengeScore: slot((challenge) => challenge.score),
      challengeCounterCase: slot((challenge) => challenge.counterCase),
      challengeEvidence: slot((challenge) => challenge.evidence),
      challengeEvidenceNote: slot((challenge) => challenge.evidenceNote),
      challengeQuestion: slot((challenge) => challenge.question),
      challengeUnavailable: slot((challenge) => challenge.reason || "unavailable"),
      competitorAngle: review.competitorAngle,
      biggestRiskTarget: review.biggestRisk.target,
      biggestRiskDecision: review.biggestRisk.decision,
      biggestRiskWhy: review.biggestRisk.why,
    },
  });
  return { raw, presentation };
}

export function buildRedTeamPrompt(
  request: RedTeamRequest,
  registry: RoleRegistry,
): { ok: true; system: string; user: string } | { ok: false; error: ContractError } {
  const run: DebateRun = {
    id: "red-team-context",
    brief: request.brief,
    messages: request.assessments.map((source) => ({
      id: source.id,
      speaker: source.role,
      stage: "assessment" as const,
      body: source.text,
      createdAt: "1970-01-01T00:00:00.000Z",
    })),
    phase: "challenge",
    lock: null,
    failure: null,
    verdictRequested: false,
  };
  const prompt = buildGenerationPrompt(run, "red_team", "challenge", registry);
  if (!prompt.ok) return prompt;
  const missing = missingRoles(request.assessments);
  return {
    ok: true,
    system: prompt.system,
    user: `${prompt.user}\n\n${catalog(request)}\n\nCHALLENGE SLOT ASSIGNMENTS\n${SPECIALIST_ROLES.map((role, index) => slotAssignment(request, role, index)).join("\n")}\n\nREVIEW COMPLETENESS: fields.reviewComplete must be ${missing.length === 0}; fields.missingAssessments must be ${JSON.stringify(missing)}.\n\nCite only these source ids. Do not use claims from any other idea.`,
  };
}

function providerError(error: unknown): ContractError {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: string }).code)
      : "provider_failure";
  const safe =
    code === "timeout" || code === "invalid_response" || code === "provider_failure"
      ? code
      : "provider_failure";
  return {
    code: safe,
    message:
      error instanceof Error && error.message
        ? error.message
        : "The AI provider request failed.",
  };
}

export function registerRedTeamAgent(registry: RoleRegistry = sharedRegistry): void {
  registry.register("red_team", RED_TEAM_INSTRUCTIONS);
}

export async function generateRedTeamReview(
  request: RedTeamRequest,
  client: ModelClient | null,
  registry: RoleRegistry,
): Promise<RedTeamResult> {
  const prompt = buildRedTeamPrompt(request, registry);
  if (!prompt.ok) return prompt;
  if (!client) {
    return {
      ok: false,
      error: {
        code: "missing_credentials",
        message:
          "AI provider is not configured. Set OPENAI_API_KEY on the server. Sample debates are not used.",
      },
    };
  }
  let raw = "";
  try {
    raw = await client.complete({ system: prompt.system, user: prompt.user });
  } catch (error) {
    return { ok: false, error: providerError(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch {
    return invalid("The model response was not valid JSON.");
  }
  const normalized = normalize(request, parsed);
  if (!("value" in normalized)) return normalized;
  const written = rewrite(normalized.value);
  const envelope = parseContribution("red_team", "challenge", written.raw);
  if (!envelope.ok) return { ok: false, error: envelope.error };
  if (envelope.value.decision || envelope.value.role !== "red_team") {
    return invalid("Red Team cannot emit a Chair verdict.");
  }
  return { ok: true, raw: written.raw, presentation: written.presentation };
}

export function redTeamRequestFromRun(run: DebateRun): RedTeamRequest {
  const assessments = run.messages
    .map(assessmentFromMessage)
    .filter((source): source is AssessmentSource => source !== null);
  const defense = [
    run.brief.founderEvidence,
    ...run.messages.filter((message) => message.speaker === "founder").map((message) => message.body),
  ]
    .map((item) => item.trim())
    .filter(Boolean)
    .join("\n");
  return { brief: run.brief, assessments, ...(defense ? { founderDefense: defense } : {}) };
}

export async function runRedTeamTurn(
  run: DebateRun,
  client: ModelClient | null,
  registry: RoleRegistry,
): Promise<DebateResult> {
  const started = beginTurn(run, "red_team");
  if (!started.ok || !started.value.lock) return started;
  const locked = started.value;
  const generated = await generateRedTeamReview(redTeamRequestFromRun(locked), client, registry);
  if (!generated.ok) {
    const error = {
      code: generated.error.code,
      message: generated.error.message,
      phase: locked.phase,
      role: "red_team" as const,
    };
    return { ok: false, error, value: failTurn(locked, error) };
  }
  const recorded = completeTurn(locked, generated.raw);
  if (!recorded.ok) return recorded;
  const specialists = contextSnapshot(run).messages.filter((message) => message.stage === "assessment");
  const preserved = recorded.value.messages.filter((message) => message.stage === "assessment");
  if (JSON.stringify(specialists) !== JSON.stringify(preserved)) {
    const error = {
      code: "invalid_response" as const,
      message: "Red Team must not change specialist assessments.",
      phase: locked.phase,
      role: "red_team" as const,
    };
    return { ok: false, error, value: failTurn(locked, error) };
  }
  return recorded;
}

export function presentationOrderValid(presentation: string): boolean {
  let at = -1;
  for (const header of HEADERS) {
    const next = presentation.indexOf(header);
    if (next <= at) return false;
    at = next;
  }
  const first = presentation.indexOf("CHALLENGE 1:");
  const second = presentation.indexOf("CHALLENGE 2:");
  const body = presentation.slice(first, second);
  return SLOT_LABELS.every((label) => body.includes(label));
}
