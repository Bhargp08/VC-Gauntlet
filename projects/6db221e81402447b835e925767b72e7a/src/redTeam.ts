import type { IdeaBrief } from "./brief";
import {
  FLAW_TYPES,
  SPECIALIST_ROLES,
  SPECIALIST_SCORE_SPECS,
  getPrimaryScore,
  isSpecialist,
  parseContribution,
  type ContractError,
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
import { hasAnchor, isNearIdentical } from "./textMatch";

export const RED_TEAM_INSTRUCTIONS = `You are the Red Team in VC Gauntlet. You do not pitch the startup and you do not issue a verdict. You review the other agents' reasoning: unsupported assumptions, contradictions, weak evidence, over-optimism, and unsupported pessimism.

Use only the founder brief, the SOURCE CONTRIBUTIONS block, and any founder defense in this request. Do not fetch conversations. Do not carry claims from a previous idea. Do not invent missing agents, scores, quotes, contradictions, or evidence. Write every field as a statement or an action: never phrase your reasoning as a question and never end a field with a question mark.

A simulated or hypothetical customer is not observed willingness to pay. Ability to copy or ship a feature is not proof of displacement. Two agents repeating one sentence are not independent confirmation. An unsourced market size or payment claim is not supported evidence. If founder defense supplies a fact, do not say that fact is absent.

Return JSON with summary, rationale, assumptions, risks, positionLabel, and fields. summary is one sentence. If any specialist assessment is missing, summary must name each missing role and include the phrase "not a complete committee review". If all four assessments are present, do not use that phrase. positionLabel is "challenge" when the review is complete and "partial" when it is not. Never use invest, pivot, or pass. Never return decision, verdict, citations, sources, replacementScore, revisedScore, or newScore.

Review every specialist with equal scrutiny, regardless of catalog order. Question unsupported feasibility, dependencies, integration, operational risk and delivery estimates as carefully as market reach, payment and incumbent attacks. Do not prefer early sources or fill the review only with commercial claims.

fields.challengeStatus, challengeTarget, challengeSource, challengeClaim, challengeAnchor, challengeWhy, challengeMust, challengeUnavailable, challengeFlawType, and challengeSupportsScore are arrays of exactly four strings. Slots are permanently assigned in this order: vc, customer, competitor, engineer. challengeTarget must be ["vc", "customer", "competitor", "engineer"] even for unavailable slots. Review each role once; never replace its slot with a second challenge to another role.
- substantive: challengeStatus "substantive"; challengeTarget is vc, customer, competitor, or engineer; challengeSource is that assessment's id; challengeAnchor is a verbatim fragment of at least 8 characters from that assessment; challengeClaim contains that anchor; challengeWhy and challengeMust are specific; challengeUnavailable is "unavailable". challengeFlawType classifies why the claim is weak as exactly one of unsupported_load_bearing_claim, verified_contradiction, mislabeled_evidence, or tripwire. challengeSupportsScore is the string "true" when the challenged claim is load-bearing for that agent's own stated position and score, or "false" when the agent itself already treated the claim cautiously or held it against its own position. Code, never you, converts a verified flawType into points from a fixed table; do not state a point value or a replacement score.
- unavailable: challengeStatus "unavailable"; keep challengeTarget as the assigned role; challengeSource, challengeClaim, challengeAnchor, challengeWhy, challengeMust, challengeFlawType and challengeSupportsScore are "unavailable"; challengeUnavailable explains specifically why that role has no supportable challenge or its assessment is missing. Do not invent a claim to fill the slot.

fields.contradictionStatus is "present" or "none".
- present: contradictionAgents, contradictionSources, and contradictionAnchors each have two entries. The anchors must actually oppose (for example huge market versus will not pay, or easy to build versus incumbents can copy). contradictionExplanation names the disagreement. If the two claims differ in emphasis, scope, or which part of the market they describe rather than directly conflicting about the same fact, use none: a difference of opinion is not a contradiction. Also set contradictionTarget to whichever of the two named agents' claim the contradiction falsifies, and contradictionSupportsScore to boolean true when that falsified claim was load-bearing for that agent's own position and score, boolean false otherwise. Code alone decides whether the contradiction is confirmed and priced; you only classify it, and never state a point value.
- none: those arrays are empty and contradictionExplanation explicitly says there is no contradiction.

fields.unansweredQuestion states, in one declarative sentence, the most important unresolved issue. Never phrase it as a question.
fields.revisionWarranted is boolean. If true, revisionTarget is a supplied role and revisionPosition is a score or position that appears in that assessment. revisionReason says why it should be provisional or revised. Do not propose a replacement number. If false, revisionTarget and revisionPosition are "unavailable" and revisionReason says why no revision is warranted.
fields.missingAssessments lists absent role ids in order vc, customer, competitor, engineer. fields.reviewComplete is true only when none are missing. An unavailable challenge is not a missing assessment: a complete review can have unavailable slots.
assumptions use founder_provided, supported_evidence, assumption, or unknown. supported_evidence needs evidenceNote and only for facts the founder or a cited observation actually supplied. Label simulated preferences, copyability, correlated wording, and unsourced market or payment claims as assumption or unknown. risks is a non-empty array.`;

const ROLE_LABEL: Record<SpecialistRole, string> = {
  vc: "VC",
  customer: "Customer",
  competitor: "Competitor",
  engineer: "Engineer",
};

const HEADERS = [
  "RED TEAM SUMMARY:",
  "CHALLENGE 1:",
  "CHALLENGE 2:",
  "CHALLENGE 3:",
  "CHALLENGE 4:",
  "BIGGEST CONTRADICTION:",
  "MOST IMPORTANT UNRESOLVED ISSUE:",
  "WHO SHOULD REVISE:",
] as const;

const OPPOSITES: Array<[RegExp[], RegExp[]]> = [
  [
    [/will not pay/i, /won't pay/i, /willingness to pay: low/i, /nobody (?:i know )?would buy/i],
    [/will pay/i, /willingness to pay: high/i, /huge market/i, /\$\d/i, /total market/i],
  ],
  [
    [/easy to build/i, /weekend project/i, /trivial to build/i],
    [/can copy/i, /ship in a sprint/i, /copy instantly/i],
  ],
  [
    [/pain score: [7-9]/i, /severe pain/i, /high pain/i],
    [/will not pay/i, /willingness to pay: low/i],
  ],
];

export interface AssessmentSource {
  id: string;
  role: SpecialistRole;
  positionLabel: string;
  score?: number;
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
  claim: string;
  anchor: string;
  why: string;
  must: string;
  reason: string;
  /** A FlawType value for a substantive slot, "unavailable" for an unavailable one. */
  flawType: string;
  /** "true" or "false" for a substantive slot, "unavailable" for an unavailable one. */
  supportsScore: string;
}

interface Normalized {
  summary: string;
  challenges: ChallengeSlot[];
  contradiction: string;
  question: string;
  revision: string;
  missing: SpecialistRole[];
  reviewComplete: boolean;
  targetedRoles: SpecialistRole[];
  questions: string[];
  sourceRefs: string[];
  assumptions: unknown;
  risks: string[];
  revisionWarranted: boolean;
  /** The pair agent whose claim the contradiction falsifies, or "unavailable" when none was priceable. */
  contradictionTarget: string;
  /** That target's own anchor, or "unavailable" when none was priceable. */
  contradictionAnchor: string;
  contradictionSupportsScore: boolean;
  /** True only when the contradiction verified and passed opposes(): the only case the ledger prices. */
  contradictionPriceable: boolean;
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

function oneSentence(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  const marks = trimmed.match(/[.!?]/g) ?? [];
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

function opposes(left: string, right: string): boolean {
  return OPPOSITES.some(([a, b]) => {
    const leftA = a.some((pattern) => pattern.test(left));
    const rightB = b.some((pattern) => pattern.test(right));
    const leftB = b.some((pattern) => pattern.test(left));
    const rightA = a.some((pattern) => pattern.test(right));
    return (leftA && rightB) || (leftB && rightA);
  });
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

function evidenceConflict(request: RedTeamRequest, assumptions: unknown): string | null {
  if (!Array.isArray(assumptions)) return "Assumptions must be an array.";
  const shared = sharedSentences(request.assessments);
  for (const item of assumptions) {
    const record = asRecord(item);
    if (!record || record.grounding !== "supported_evidence") continue;
    const statement = typeof record.statement === "string" ? record.statement : "";
    const note = typeof record.evidenceNote === "string" ? record.evidenceNote : "";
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
    if (shared.length > 0 && /independently confirmed|both agents prove|confirmed by both/i.test(combined)) {
      return "Repeated wording is not supported evidence of independent confirmation.";
    }
  }
  return null;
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

function citesPosition(source: AssessmentSource, position: string): boolean {
  const needle = position.trim().toLowerCase();
  if (needle.length < 2 || needle === "unavailable") return false;
  return blob(source).toLowerCase().includes(needle);
}

function ignoresDefense(defense: string, why: string): boolean {
  if (!/paid contract|signed a paid|purchased/i.test(defense)) return false;
  if (!/no evidence|nobody has paid|unproven willingness|untested willingness/i.test(why)) {
    return false;
  }
  return !/paid contract|signed a paid|purchased/i.test(why);
}

function missingRoles(assessments: AssessmentSource[]): SpecialistRole[] {
  const present = new Set(assessments.map((source) => source.role));
  return SPECIALIST_ROLES.filter((role) => !present.has(role));
}

function catalog(request: RedTeamRequest): string {
  const lines = ["SOURCE CONTRIBUTIONS"];
  if (request.assessments.length === 0) lines.push("(none)");
  for (const source of request.assessments) {
    lines.push(
      `- id: ${source.id} role: ${source.role} position: ${source.positionLabel}${
        source.score === undefined ? "" : ` score: ${source.score}`
      }`,
    );
    lines.push(source.text);
  }
  lines.push("", "FOUNDER DEFENSE:", request.founderDefense?.trim() || "(none)");
  return lines.join("\n");
}

export function assessmentFromMessage(message: DebateMessage): AssessmentSource | null {
  if (message.speaker === "founder" || !isSpecialist(message.speaker) || message.stage !== "assessment" || !message.envelope) {
    return null;
  }
  const envelope = message.envelope;
  const score = getPrimaryScore(envelope);
  const { field, max } = SPECIALIST_SCORE_SPECS[message.speaker];
  const text = [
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
    ...(envelope.vc ? { score: envelope.vc.score } : {}),
    text,
  };
}

export function renderRedTeamCard(review: Normalized): string {
  const lines = ["RED TEAM SUMMARY:", review.summary, ""];
  review.challenges.forEach((challenge, index) => {
    lines.push(`CHALLENGE ${index + 1}:`);
    if (challenge.status === "unavailable") {
      lines.push(`Target Agent: ${ROLE_LABEL[challenge.target]}`);
      lines.push("Specific Claim: unavailable");
      lines.push(`Why It Is Weak: unavailable — ${challenge.reason}`);
      lines.push("What Must Be True For This Claim To Hold: unavailable");
    } else {
      lines.push(`Target Agent: ${ROLE_LABEL[challenge.target!]}`);
      lines.push(`Specific Claim: ${challenge.claim}`);
      lines.push(`Why It Is Weak: ${challenge.why}`);
      lines.push(`What Must Be True For This Claim To Hold: ${challenge.must}`);
    }
    lines.push("");
  });
  lines.push("BIGGEST CONTRADICTION:", review.contradiction, "");
  lines.push("MOST IMPORTANT UNRESOLVED ISSUE:", review.question, "");
  lines.push("WHO SHOULD REVISE:", review.revision);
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
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  if (!oneSentence(summary)) return invalid("RED TEAM SUMMARY must be one sentence.");
  const positionLabel = typeof record.positionLabel === "string" ? record.positionLabel.trim().toLowerCase() : "";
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

  const status = stringList(fields.challengeStatus, SPECIALIST_ROLES.length);
  const target = stringList(fields.challengeTarget, SPECIALIST_ROLES.length);
  const source = stringList(fields.challengeSource, SPECIALIST_ROLES.length);
  const claim = stringList(fields.challengeClaim, SPECIALIST_ROLES.length);
  const anchor = stringList(fields.challengeAnchor, SPECIALIST_ROLES.length);
  const why = stringList(fields.challengeWhy, SPECIALIST_ROLES.length);
  const must = stringList(fields.challengeMust, SPECIALIST_ROLES.length);
  const unavailable = stringList(fields.challengeUnavailable, SPECIALIST_ROLES.length);
  const flawType = stringList(fields.challengeFlawType, SPECIALIST_ROLES.length);
  const slotSupportsScore = stringList(fields.challengeSupportsScore, SPECIALIST_ROLES.length);
  if (
    !status || !target || !source || !claim || !anchor || !why || !must || !unavailable ||
    !flawType || !slotSupportsScore
  ) {
    return invalid("Red Team must return four role-specific challenge slots.");
  }

  const defense = request.founderDefense?.trim() ?? "";
  const challenges: ChallengeSlot[] = [];
  for (let i = 0; i < SPECIALIST_ROLES.length; i += 1) {
    const assigned = SPECIALIST_ROLES[i];
    if (roleFrom(target[i]) !== assigned) {
      return invalid("Challenge slots must review vc, customer, competitor, engineer once each in that order.");
    }
    if (status[i] === "unavailable") {
      if (!unavailable[i] || unavailable[i] === "unavailable") {
        return invalid("An unavailable challenge slot must include a reason.");
      }
      if ([source[i], claim[i], anchor[i], why[i], must[i]].some((value) => value !== "unavailable")) {
        return invalid("An unavailable slot cannot contain a fabricated source or claim.");
      }
      if (flawType[i] !== "unavailable" || slotSupportsScore[i] !== "unavailable") {
        return invalid("An unavailable challenge slot cannot classify a flaw or score support.");
      }
      challenges.push({
        status: "unavailable",
        target: assigned,
        sourceId: "unavailable",
        claim: "unavailable",
        anchor: "unavailable",
        why: "unavailable",
        must: "unavailable",
        reason: unavailable[i],
        flawType: "unavailable",
        supportsScore: "unavailable",
      });
      continue;
    }
    if (status[i] !== "substantive") return invalid("Challenge status must be substantive or unavailable.");
    const role = roleFrom(target[i]);
    const cited = ids.get(source[i]);
    if (!role || !cited || cited.role !== role) {
      return invalid("A challenge source is outside the supplied assessments.");
    }
    if (!hasAnchor(blob(cited), anchor[i]) || !claim[i].toLowerCase().includes(anchor[i].toLowerCase())) {
      return invalid("A challenge must quote or faithfully include a fragment of the cited claim.");
    }
    if (why[i].length < 20 || must[i].length < 20) {
      return invalid("Each substantive challenge needs a weakness and a condition.");
    }
    if (ignoresDefense(defense, why[i])) {
      return invalid("A challenge cannot deny founder defense that was supplied.");
    }
    if (!(FLAW_TYPES as readonly string[]).includes(flawType[i])) {
      return invalid("Each substantive challenge must classify its flaw as one of the fixed flaw types.");
    }
    const normalizedSupports = slotSupportsScore[i].toLowerCase();
    if (normalizedSupports !== "true" && normalizedSupports !== "false") {
      return invalid("challengeSupportsScore must be true or false.");
    }
    challenges.push({
      status: "substantive",
      target: role,
      sourceId: cited.id,
      claim: claim[i],
      anchor: anchor[i],
      why: why[i],
      must: must[i],
      reason: "",
      flawType: flawType[i],
      supportsScore: normalizedSupports,
    });
  }

  // Overturns the formerly narrative-only treatment of this block (Bharg, 2026-11-06): a
  // contradiction that verifies against the supplied assessments AND passes the opposes()
  // vocabulary check now prices a ledger deduction against contradictionTarget, classified
  // verified_contradiction. Attribution is still guarded exactly as before — a source id that
  // was never supplied, one agent named twice, or two agents whose assessments are the same
  // claim all still fail the stage outright — and casing, phrasing, and leftover slot arrays
  // are still normalised rather than rejected. What changed is that the "disagree" branch below
  // (verified anchors that pass opposes()) is now also the only branch that prices anything;
  // the "different positions" and unverified branches remain narrative, exactly as before.
  const contradictionStatus =
    typeof fields.contradictionStatus === "string" ? fields.contradictionStatus.trim().toLowerCase() : "";
  const agents = stringList(fields.contradictionAgents) ?? [];
  const contradictionSources = stringList(fields.contradictionSources) ?? [];
  const contradictionAnchors = stringList(fields.contradictionAnchors) ?? [];
  const explanation =
    typeof fields.contradictionExplanation === "string" ? fields.contradictionExplanation.trim() : "";
  let contradiction = "";
  let contradictionTarget = "unavailable";
  let contradictionAnchor = "unavailable";
  let contradictionSupportsScore = false;
  let contradictionPriceable = false;
  if (
    contradictionStatus === "present" &&
    explanation &&
    agents.length === 2 &&
    contradictionSources.length === 2 &&
    contradictionAnchors.length === 2
  ) {
    const pair = [0, 1].map((index) => {
      const role = roleFrom(agents[index]);
      const cited = ids.get(contradictionSources[index]);
      return { role, cited, anchor: contradictionAnchors[index] };
    });
    if (pair.some((item) => !item.role || !item.cited || item.cited.role !== item.role)) {
      return invalid("A contradiction cites an assessment that was not supplied.");
    }
    if (pair[0].role === pair[1].role) return invalid("A contradiction needs two agents.");
    if (isNearIdentical(pair[0].cited!.text, pair[1].cited!.text)) {
      return invalid("A contradiction needs two assessments that actually differ, not the same claim from two roles.");
    }
    const first = pair[0];
    const second = pair[1];
    const firstLabel = ROLE_LABEL[first.role!];
    const secondLabel = ROLE_LABEL[second.role!];
    // An anchor that cannot be traced back to the cited assessment is dropped rather than
    // reproduced: the disagreement is still recorded, but no unverified quote is published.
    const verified = pair.every((item) => hasAnchor(blob(item.cited!), item.anchor));
    if (verified) {
      // A verified contradiction must name which pair member it falsifies and whether that
      // claim actually supported the agent's own score, same as a challenge slot.
      const targetRole = roleFrom(
        typeof fields.contradictionTarget === "string" ? fields.contradictionTarget : "",
      );
      if (!targetRole || (targetRole !== first.role && targetRole !== second.role)) {
        return invalid("A contradiction's target must name one of the two disputing agents.");
      }
      if (typeof fields.contradictionSupportsScore !== "boolean") {
        return invalid("contradictionSupportsScore must be boolean.");
      }
      contradictionTarget = targetRole;
      contradictionAnchor = targetRole === first.role ? first.anchor : second.anchor;
      contradictionSupportsScore = fields.contradictionSupportsScore;
    }
    if (!verified) {
      contradiction = `${firstLabel} and ${secondLabel} were reported as disagreeing. ${explanation} The quoted anchors could not be verified against the supplied assessments, so this record does not reproduce them.`;
    } else if (opposes(first.anchor, second.anchor)) {
      contradiction = `${firstLabel} and ${secondLabel} disagree. ${firstLabel} claims "${first.anchor}" while ${secondLabel} claims "${second.anchor}". ${explanation}`;
      contradictionPriceable = true;
    } else {
      // A claimed contradiction the vocabulary cannot confirm is recorded as a difference in
      // position: both anchors are verified quotes from two distinct supplied agents, so nothing
      // is invented either way, and nothing is priced either way.
      contradiction = `${firstLabel} claims "${first.anchor}" while ${secondLabel} claims "${second.anchor}". These are recorded as different positions rather than a direct contradiction. ${explanation}`;
    }
  } else if (contradictionStatus === "present") {
    contradiction = explanation
      ? `The Red Team recorded a disagreement it did not attribute to two supplied claims. ${explanation}`
      : "The Red Team recorded no attributable contradiction in the supplied claims.";
  } else if (explanation) {
    contradiction = /no contradiction/i.test(explanation) ? explanation : `No contradiction was recorded. ${explanation}`;
  } else {
    contradiction = "No contradiction was recorded in the supplied claims.";
  }

  // A statement or a question is accepted here: the prompt asks for statements, but a
  // prose field must never be able to reject an otherwise valid review.
  const question = typeof fields.unansweredQuestion === "string" ? fields.unansweredQuestion.trim() : "";
  if (!question || /[\r\n]/.test(question)) return invalid("The unresolved issue must be one non-empty line.");

  if (typeof fields.revisionWarranted !== "boolean") {
    return invalid("revisionWarranted must be boolean.");
  }
  const revisionTarget = typeof fields.revisionTarget === "string" ? fields.revisionTarget.trim() : "";
  const revisionPosition = typeof fields.revisionPosition === "string" ? fields.revisionPosition.trim() : "";
  const revisionReason = typeof fields.revisionReason === "string" ? fields.revisionReason.trim() : "";
  if (!revisionReason || /replacement score|should be \d+|change (?:the|their) score to \d+/i.test(revisionReason)) {
    return invalid("Revision guidance cannot assign a replacement score.");
  }
  let revision = "";
  if (fields.revisionWarranted) {
    const role = roleFrom(revisionTarget);
    const cited = request.assessments.find((source) => source.role === role);
    if (!role || !cited || !citesPosition(cited, revisionPosition)) {
      return invalid("Revision must cite a score or position that was actually supplied.");
    }
    revision = `${ROLE_LABEL[role]} should revise ${revisionPosition} because ${revisionReason} This does not assign a replacement score.`;
  } else {
    if (revisionTarget !== "unavailable" || revisionPosition !== "unavailable") {
      return invalid("An unwarranted revision must not name a replacement position.");
    }
    revision = `No revision is warranted. ${revisionReason}`;
  }
  if (missing.length > 0) {
    revision += ` Missing assessments: ${missing.map((role) => ROLE_LABEL[role]).join(", ")}.`;
  }

  const targeted = [
    ...new Set(
      challenges.flatMap((challenge) => (challenge.status === "substantive" ? [challenge.target] : [])),
    ),
  ];
  const questions = challenges.flatMap((challenge) =>
    challenge.status === "substantive" ? [challenge.must] : [],
  );
  return {
    ok: true,
    value: {
      summary,
      challenges,
      contradiction,
      question,
      revision,
      missing,
      reviewComplete,
      targetedRoles: targeted,
      questions: questions.length > 0 ? questions : [question],
      sourceRefs: challenges.flatMap((challenge) =>
        challenge.status === "substantive" ? [challenge.sourceId] : [],
      ),
      assumptions: record.assumptions,
      risks,
      revisionWarranted: fields.revisionWarranted,
      contradictionTarget,
      contradictionAnchor,
      contradictionSupportsScore,
      contradictionPriceable,
    },
  };
}

function rewrite(review: Normalized): { raw: string; presentation: string } {
  const presentation = renderRedTeamCard(review);
  const slot = <T>(pick: (challenge: ChallengeSlot) => T) => review.challenges.map(pick);
  const raw = JSON.stringify({
    summary: review.summary,
    rationale: presentation,
    assumptions: review.assumptions,
    risks: review.risks,
    positionLabel: review.reviewComplete ? "challenge" : "partial",
    fields: {
      targetedRoles: review.targetedRoles,
      questions: review.questions,
      sourceRefs: review.sourceRefs,
      presentation,
      reviewComplete: review.reviewComplete,
      missingAssessments: review.missing,
      challengeStatus: slot((challenge) => challenge.status),
      challengeTarget: slot((challenge) => challenge.target),
      challengeSource: slot((challenge) => challenge.sourceId),
      challengeClaim: slot((challenge) => challenge.claim),
      challengeAnchor: slot((challenge) => challenge.anchor),
      challengeWhy: slot((challenge) => challenge.why),
      challengeMust: slot((challenge) => challenge.must),
      challengeUnavailable: slot((challenge) => challenge.reason || "unavailable"),
      challengeFlawType: slot((challenge) => challenge.flawType),
      challengeSupportsScore: slot((challenge) => challenge.supportsScore),
      revisionWarranted: review.revisionWarranted,
      contradiction: review.contradiction,
      contradictionTarget: review.contradictionTarget,
      contradictionAnchor: review.contradictionAnchor,
      contradictionSupportsScore: review.contradictionSupportsScore,
      contradictionPriceable: review.contradictionPriceable,
      unansweredQuestion: review.question,
      revision: review.revision,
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
  return {
    ok: true,
    system: prompt.system,
    user: `${prompt.user}\n\n${catalog(request)}\n\nREVIEW SLOT ASSIGNMENTS\n${SPECIALIST_ROLES.map((role, index) => `Slot ${index + 1}: ${role}; source id: ${request.assessments.find((source) => source.role === role)?.id ?? "unavailable (assessment missing)"}`).join("\n")}\n\nREVIEW COMPLETENESS: fields.reviewComplete must be ${missingRoles(request.assessments).length === 0}; fields.missingAssessments must be ${JSON.stringify(missingRoles(request.assessments))}. This depends on supplied assessments, not on whether challenges are substantive.\n\nCite only these source ids. Do not use claims from any other idea.`,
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
  return (
    body.includes("Target Agent:") &&
    body.includes("Specific Claim:") &&
    body.includes("Why It Is Weak:") &&
    body.includes("What Must Be True For This Claim To Hold:")
  );
}
