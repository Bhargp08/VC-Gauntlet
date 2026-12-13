import { validateBrief } from "./brief";
import {
  SPECIALIST_ROLES,
  SPECIALIST_SCORE_SPECS,
  getPrimaryScore,
  parseModelJson,
  type ChairVerdict,
  type RoleEnvelope,
  type RoleId,
  type RoleRegistry,
  type SpecialistRole,
} from "./contract";
import {
  beginTurn,
  completeTurn,
  failTurn,
  requiredStagesComplete,
  type DebateFailure,
  type DebateMessage,
  type DebateResult,
  type DebateRun,
} from "./debate";
import { generateContribution, sharedRegistry, type ModelClient } from "./provider";
import { normalizeForMatch } from "./textMatch";

export const DISPLAY_VERDICTS = ["GO", "PIVOT", "KILL"] as const;
export type DisplayVerdict = (typeof DISPLAY_VERDICTS)[number];

export const PIVOT_DIMENSIONS = ["customer", "product", "wedge", "business_model"] as const;
export type PivotDimension = (typeof PIVOT_DIMENSIONS)[number];

const CHANGE_SOURCES = [
  "red_team",
  "vc",
  "customer",
  "competitor",
  "engineer",
  "founder",
  "none",
] as const;

type ChangeSource = (typeof CHANGE_SOURCES)[number];

export const CHALLENGE_REVIEW_STATUSES = ["answered", "weak", "unanswered"] as const;
export type ChallengeReviewStatus = (typeof CHALLENGE_REVIEW_STATUSES)[number];

/** The Chair dimension whose reasoning must address a weak or unanswered challenge to that specialist. */
export const CHALLENGE_DIMENSIONS: Record<SpecialistRole, { label: string; reasonKey: string }> = {
  vc: { label: "Fundability", reasonKey: "fundabilityReason" },
  customer: { label: "Demand", reasonKey: "demandReason" },
  competitor: { label: "Defensibility", reasonKey: "defensibilityReason" },
  engineer: { label: "Buildability", reasonKey: "buildabilityReason" },
};

const SECTION_LABELS = [
  "FINAL VERDICT",
  "INVESTMENT CONFIDENCE",
  "SCORES",
  "BRUTAL ONE-LINE SUMMARY",
  "STRONGEST EVIDENCE",
  "BIGGEST UNRESOLVED RISK",
  "WHAT CHANGED DURING DEBATE",
  "RED TEAM CHALLENGES",
  "TOP 3 KILL RISKS",
  "CHEAPEST TEST THIS WEEK",
  "RECOMMENDED 72-HOUR MVP",
  "FINAL COMMITTEE NOTE",
] as const;

const ROLE_LABEL: Record<string, string> = {
  vc: "VC",
  customer: "Customer",
  competitor: "Competitor",
  engineer: "Engineer",
  red_team: "Red Team",
  founder: "founder",
};

// Keys that belong under fields/decision. Used to recover a payload the model flattened onto
// the wrong level, or nested one level deeper than asked, instead of rejecting the whole turn.
const FIELD_KEYS = new Set([
  "displayVerdict", "confidence", "demand", "demandReason", "buildability", "buildabilityReason",
  "fundability", "fundabilityReason", "defensibility", "defensibilityReason", "brutalSummary",
  "strongestEvidence", "strongestArgument", "outweighedArgument", "weakestAssumption",
  "biggestUnresolvedRisk", "whatChanged", "evidenceWeighting", "finalNote", "killRisks",
  "debateChanged", "changeSource", "changeExcerpt", "concessionsCited", "testParticipant",
  "testAction", "testObservable", "testSuccess", "testFailure", "testDays", "mvpWorkflow",
  "mvpManual", "mvpMustWork", "mvpHours", "doNotBuild", "fatalObjection", "disconfirmation",
  "goPain", "goBuildable", "goSwitch", "goRevenue", "goCompetition", "pivotDimension",
  "pivotDirection", "formattedVerdict", "challengeReviewStatus", "challengeReviewNote",
]);

const DECISION_KEYS = new Set([
  "verdict", "decisiveReasons", "disagreements", "unresolvedRisks", "nextSteps", "pivotDirection",
]);

// Names the model has used in practice to wrap the whole response one level deeper than asked.
const WRAPPER_KEYS = ["chair", "verdict", "output", "response", "result", "payload", "data", "content", "message"];

export const CHAIR_INSTRUCTIONS = `You are the Investment Committee Chair for VC Gauntlet. You are the final decision-maker: disciplined, clear, and decisive. You are not another debater and you do not add a fifth opinion. You evaluate the full debate and decide what the founder should do next. You care about evidence quality, not loud opinions.

Use these exact keys inside fields: displayVerdict, confidence, demand, demandReason, buildability, buildabilityReason, fundability, fundabilityReason, defensibility, defensibilityReason, brutalSummary, strongestEvidence, strongestArgument, outweighedArgument, weakestAssumption, biggestUnresolvedRisk, whatChanged, evidenceWeighting, finalNote, killRisks, debateChanged, changeSource, concessionsCited, testParticipant, testAction, testObservable, testSuccess, testFailure, testDays, mvpWorkflow, mvpManual, mvpMustWork, mvpHours, doNotBuild. Reasons and narrative fields are nonempty explanatory strings. Use changeExcerpt when debateChanged is true. For GO also include explanatory strings goPain, goBuildable, goSwitch, goRevenue, goCompetition. For PIVOT include pivotDimension and pivotDirection in fields and the same pivotDirection in decision; finalNote must include that exact direction. Omit pivotDirection for other verdicts. For KILL include fatalObjection and tell the founder to stop or do not build in finalNote; omit disconfirmation unless a bounded prototype is justified. Do not provide formattedVerdict: the adapter renders it. decision must include verdict and nonempty string arrays decisiveReasons, disagreements, unresolvedRisks, nextSteps. Include biggestUnresolvedRisk in decision.unresolvedRisks and name the disagreeing specialists in decision.disagreements.

The startup under evaluation is only the founder brief in the transcript. Do not treat VC Gauntlet, this software, or the committee product as the idea being judged.

Use GO only when the supplied record supports all five: the pain is real, the product is buildable, the customer has a reason to switch, revenue is plausible, and competition is survivable. Use PIVOT when the problem is real but the customer, product scope, wedge, or business model must change — say exactly which one and how. Use KILL when pain is weak, the customer will not switch or pay, incumbents can crush it, technical risk is too high, it is a feature not a company, or the founder has not answered the core objection. Incomplete input is not a verdict; the adapter rejects it before you speak.

Do not average specialist scores. Do not translate VC INVEST, MAYBE, or PASS into your verdict. MAYBE is not PIVOT. Name the strongest argument, the argument it outweighed, and the weakest assumption. Attribute every change to a supplied challenge, rebuttal, or founder message. If none changed your conclusion, say that it did not change the conclusion. Never invent interviews, research, citations, founder defense, or concessions. Treat simulated customer preference and hypothetical incumbent attacks as assumptions unless the transcript marks them supported.

Return one JSON object. positionLabel and decision.verdict are invest, pivot, or pass — never INVEST, MAYBE, or PASS. fields.displayVerdict is GO, PIVOT, or KILL and must map to that verdict (GO=invest, PIVOT=pivot, KILL=pass). confidence is an integer 0-100 expressing your judgment, not a calibrated success probability. Demand, Buildability, Fundability, and Defensibility are integers 0-10, each with a short reason. killRisks has exactly three distinct strings. The seven-day test sets fields.testParticipant, testAction, testObservable, testSuccess, and testFailure as nonempty strings naming a participant, action, observable result, success threshold, and failure threshold, plus fields.testDays as an integer from 1 to 7. The 72-hour MVP sets fields.mvpWorkflow, mvpManual, and mvpMustWork as nonempty strings naming the trimmed workflow, what can be manual, and what must work, plus fields.mvpHours as an integer from 1 to 72. KILL sets doNotBuild true and tells the founder not to build. PIVOT sets pivotDimension to customer, product, wedge, or business_model and pivotDirection to the exact change. When debateChanged is false, fields.whatChanged must include the exact phrase "did not change the conclusion" and changeSource is none; otherwise changeSource names the speaker and changeExcerpt quotes that speaker. concessionsCited lists only roles whose rebuttal changed. If the founder sent no message, do not describe a defense.

The Red Team challenged each specialist's decision, and each specialist answered in its rebuttal; the dossier's RED TEAM CHALLENGES AND ANSWERS block pairs them. Judge every answer. fields.challengeReviewStatus and fields.challengeReviewNote are arrays of exactly four strings in the order vc, customer, competitor, engineer. Each status is answered, weak, or unanswered; each note says in one sentence why. A challenge the dossier marks UNANSWERED must be unanswered. For every weak or unanswered challenge, name that specialist and address the challenge in the reason for its dimension: VC in fundabilityReason, Customer in demandReason, Competitor in defensibilityReason, Engineer in buildabilityReason. There are no point deductions: the consequence of a weak or missing answer is your judgment.`;

export function registerChair(registry: RoleRegistry = sharedRegistry): void {
  registry.register("chair", CHAIR_INSTRUCTIONS);
}

export function sharedVerdictFor(display: DisplayVerdict): ChairVerdict {
  if (display === "GO") return "invest";
  if (display === "PIVOT") return "pivot";
  return "pass";
}

export function displayVerdictFor(verdict: ChairVerdict): DisplayVerdict {
  if (verdict === "invest") return "GO";
  if (verdict === "pivot") return "PIVOT";
  return "KILL";
}

export function chairVerdictFromScores(_scores: number[]): null {
  return null;
}

export function chairContextGap(run: DebateRun): string | null {
  const brief = validateBrief(run.brief);
  if (!brief.ok) return "The idea brief is missing required fields. No verdict was produced.";
  if (!requiredStagesComplete(run)) {
    return "Required debate stages are missing. No verdict was produced.";
  }
  return null;
}

interface ChairParts {
  display: DisplayVerdict;
  shared: ChairVerdict;
  confidence: number;
  scores: Array<{ label: string; score: number; reason: string }>;
  brutalSummary: string;
  strongestEvidence: string;
  strongestArgument: string;
  outweighedArgument: string;
  weakestAssumption: string;
  biggestUnresolvedRisk: string;
  whatChanged: string;
  evidenceWeighting: string;
  killRisks: string[];
  testText: string;
  mvpText: string;
  finalNote: string;
  founderLine: string;
  pivotDirection?: string;
  assumptions: RoleEnvelope["assumptions"];
  disagreements: string[];
  unresolvedRisks: string[];
  decisiveReasons: string[];
  challengeReview: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function pickKnownKeys(source: Record<string, unknown>, known: Set<string>): Record<string, unknown> | null {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (known.has(key)) picked[key] = value;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

function readDecision(record: Record<string, unknown>): Record<string, unknown> | null {
  let decision = asRecord(record.decision) ?? pickKnownKeys(record, DECISION_KEYS);
  // A bare verdict string (e.g. "decision": "pass") still needs to end up as decision.verdict,
  // even when the rest of the decision shape was recovered separately from flattened keys.
  if (typeof record.decision === "string") {
    decision = decision ? { ...decision, verdict: record.decision } : { verdict: record.decision };
  }
  return decision;
}

function shapeFromRecord(
  record: Record<string, unknown>,
): { record: Record<string, unknown>; fields: Record<string, unknown>; decision: Record<string, unknown> } | null {
  const fields = asRecord(record.fields) ?? pickKnownKeys(record, FIELD_KEYS);
  const decision = readDecision(record);
  if (!fields || !decision) return null;
  return { record, fields, decision };
}

/**
 * Recovers the envelope record, fields, and decision from a payload that answered the required
 * shape in a way the model actually produces in practice: everything nested one level deeper
 * under a wrapper key such as "chair" or "verdict" (even when a sibling summary is present),
 * nested two wrapper levels deep, fields.* / decision.* flattened onto the record, or decision
 * supplied as a bare verdict string. Nothing here invents content: every field still has to pass
 * its own check below, and a response that truly lacks the required data still fails there.
 */
function extractChairShape(
  parsed: unknown,
): { record: Record<string, unknown>; fields: Record<string, unknown>; decision: Record<string, unknown> } | null {
  const top = asRecord(parsed);
  if (!top) return null;

  const direct = shapeFromRecord(top);
  if (direct) return direct;

  const candidates: Record<string, unknown>[] = [];
  for (const key of WRAPPER_KEYS) {
    const inner = asRecord(top[key]);
    if (inner) candidates.push(inner);
  }
  for (const value of Object.values(top)) {
    const inner = asRecord(value);
    if (inner && !candidates.includes(inner)) candidates.push(inner);
  }

  for (const candidate of candidates) {
    const shaped = shapeFromRecord(candidate);
    if (shaped) return shaped;
    // One more level: { output: { chair: envelope } }
    for (const key of WRAPPER_KEYS) {
      const deeper = asRecord(candidate[key]);
      if (!deeper) continue;
      const nested = shapeFromRecord(deeper);
      if (nested) return nested;
    }
  }
  return null;
}

/** Whether fields.biggestUnresolvedRisk appears in decision.unresolvedRisks (case/whitespace tolerant). */
function unresolvedRiskCovers(biggest: string, risks: string[]): boolean {
  const needle = normalizeForMatch(biggest);
  if (needle.length < 8) return false;
  return risks.some((risk) => {
    const hay = normalizeForMatch(risk);
    return hay.includes(needle) || needle.includes(hay);
  });
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function integer(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function stringList(value: unknown): string[] | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  const items = value.map((item) => (typeof item === "string" ? item.trim() : ""));
  if (items.some((item) => !item)) return null;
  return items;
}

function blindAverage(value: string): boolean {
  return /\baverage[ds]?\b/i.test(value) && !/did not average|not an average|without averaging/i.test(value);
}

/**
 * Whether "conceded" is used to attribute a concession to one of the named specialists, as
 * opposed to ordinary prose (e.g. "despite points conceded in earlier rounds" or "the committee
 * conceded this is a narrow wedge"). Only an attributed concession is a claim about the
 * transcript, so only that case requires concessionsCited to back it up.
 */
function concessionAttributedToRole(value: string): boolean {
  const roleNames = Object.values(ROLE_LABEL).map((label) => label.toLowerCase());
  return value
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => {
      if (!/\bconceded\b/i.test(sentence)) return false;
      const lower = sentence.toLowerCase();
      return roleNames.some((name) => lower.includes(name));
    });
}

function founderMessages(run: DebateRun): DebateMessage[] {
  return run.messages.filter((message) => message.speaker === "founder");
}

function speakerText(message: DebateMessage): string {
  const envelope = message.envelope;
  const questions = envelope && Array.isArray(envelope.fields.questions) ? envelope.fields.questions : [];
  return [message.body, envelope?.summary, envelope?.rationale, envelope?.changeReason, ...questions]
    .filter((item): item is string => typeof item === "string")
    .join("\n");
}

function latestSpecialistLabels(run: DebateRun): string[] {
  return SPECIALIST_ROLES.map((role) => {
    const rebuttal = [...run.messages].reverse().find(
      (message) => message.speaker === role && message.stage === "rebuttal",
    );
    return rebuttal?.envelope?.positionLabel ?? "";
  }).filter(Boolean);
}

/**
 * Whether decision.disagreements names a specialist. Accepts the display label or role id
 * case-insensitively (e.g. "customer", "Customer", "vc") without rewriting the model's text.
 */
function disagreementsNameSpecialist(blob: string, role: (typeof SPECIALIST_ROLES)[number]): boolean {
  const label = ROLE_LABEL[role].toLowerCase();
  if (role === "vc" || label.length <= 2) {
    return new RegExp(`\\b${role}\\b`, "i").test(blob) || new RegExp(`\\b${label}\\b`, "i").test(blob);
  }
  return blob.includes(label) || new RegExp(`\\b${role}\\b`, "i").test(blob);
}

function namedDisagreeingSpecialists(disagreements: string[]): string[] {
  const blob = disagreements.join(" ").toLowerCase();
  return SPECIALIST_ROLES.filter((role) => disagreementsNameSpecialist(blob, role)).map(
    (role) => ROLE_LABEL[role],
  );
}

function roleChanged(run: DebateRun, role: string): boolean | null {
  const rebuttal = run.messages.find(
    (message) => message.speaker === role && message.stage === "rebuttal",
  );
  return typeof rebuttal?.envelope?.changed === "boolean" ? rebuttal.envelope.changed : null;
}

function readSharedLabel(label: string): ChairVerdict | null {
  if (label === "INVEST" || label === "MAYBE" || label === "PASS") return null;
  if ((DISPLAY_VERDICTS as readonly string[]).includes(label)) {
    return sharedVerdictFor(label as DisplayVerdict);
  }
  const lower = label.toLowerCase();
  if (lower === "invest" || lower === "pivot" || lower === "pass") return lower;
  return null;
}

function founderLine(run: DebateRun): string {
  const messages = founderMessages(run);
  if (messages.length === 0) return "The founder offered no defense.";
  return `Founder defense supplied: "${messages.map((message) => message.body).join(" ")}"`;
}

function contradictsFounder(run: DebateRun, value: string): boolean {
  const supplied = founderMessages(run).length > 0;
  if (!supplied && /founder (said|defended|showed|proved|provided|demonstrated)/i.test(value)) {
    return !/offered no defense|no founder defense|did not defend/i.test(value);
  }
  if (supplied && /offered no defense|no founder defense/i.test(value)) return true;
  return false;
}

export function formatChairVerdict(parts: ChairParts): string {
  const scores = parts.scores
    .map((item) => `${item.label}: ${item.score}/10 — ${item.reason}`)
    .join("\n");
  const risks = parts.killRisks.map((risk, index) => `${index + 1}. ${risk}`).join("\n");
  const changed = [
    parts.whatChanged,
    parts.founderLine,
    `The strongest argument was ${parts.strongestArgument}. It outweighed ${parts.outweighedArgument} because ${parts.evidenceWeighting}`,
    `Weakest assumption: ${parts.weakestAssumption}`,
  ].join(" ");
  const sections = [
    `FINAL VERDICT: ${parts.display}`,
    `INVESTMENT CONFIDENCE: ${parts.confidence}%`,
    `SCORES:\n${scores}`,
    `BRUTAL ONE-LINE SUMMARY:\n${parts.brutalSummary}`,
    `STRONGEST EVIDENCE:\n${parts.strongestEvidence}\nStrongest argument: ${parts.strongestArgument}`,
    `BIGGEST UNRESOLVED RISK:\n${parts.biggestUnresolvedRisk}`,
    `WHAT CHANGED DURING DEBATE:\n${changed}`,
    `RED TEAM CHALLENGES:\n${parts.challengeReview}`,
    `TOP 3 KILL RISKS:\n${risks}`,
    `CHEAPEST TEST THIS WEEK:\n${parts.testText}`,
    `RECOMMENDED 72-HOUR MVP:\n${parts.mvpText}`,
    `FINAL COMMITTEE NOTE:\n${parts.finalNote}`,
  ];
  return sections.join("\n\n");
}

export function parseFormattedChair(raw: string): { ok: true; display: DisplayVerdict; confidence: number; scores: number[] } | { ok: false; message: string } {
  const indexes = SECTION_LABELS.map((label) => raw.indexOf(label));
  if (indexes.some((index) => index < 0)) {
    return { ok: false, message: "The Chair output is missing a required section." };
  }
  for (let i = 1; i < indexes.length; i += 1) {
    if (indexes[i] <= indexes[i - 1]) {
      return { ok: false, message: "The Chair sections are out of order." };
    }
  }
  const verdict = raw.match(/FINAL VERDICT:\s*(GO|PIVOT|KILL)\b/);
  const confidence = raw.match(/INVESTMENT CONFIDENCE:\s*(\d{1,3})%/);
  if (!verdict || !confidence) {
    return { ok: false, message: "The Chair verdict line is malformed." };
  }
  const parsedConfidence = Number(confidence[1]);
  if (!Number.isInteger(parsedConfidence) || parsedConfidence > 100) {
    return { ok: false, message: "Investment confidence must be an integer percentage from 0 to 100." };
  }
  const scores = ["Demand", "Buildability", "Fundability", "Defensibility"].map((label) => {
    const match = raw.match(new RegExp(`${label}:\\s*(\\d{1,2})/10\\s+—\\s+\\S`));
    return match ? Number(match[1]) : null;
  });
  if (scores.some((score) => score == null || score > 10)) {
    return { ok: false, message: "Each Chair score needs an integer from 0 to 10 and a justification." };
  }
  const riskLines = raw.split("TOP 3 KILL RISKS:")[1]?.split("CHEAPEST TEST THIS WEEK:")[0] ?? "";
  const risks = [...riskLines.matchAll(/^\d+\.\s+\S.+$/gm)].map((match) => match[0]);
  if (risks.length !== 3) {
    return { ok: false, message: "The Chair must list exactly three kill risks." };
  }
  return {
    ok: true,
    display: verdict[1] as DisplayVerdict,
    confidence: parsedConfidence,
    scores: scores as number[],
  };
}

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

export interface ChallengeExchange {
  role: SpecialistRole;
  /** False when the Red Team filed no challenge for this specialist. */
  challenged: boolean;
  decision: string;
  score: string;
  counterCase: string;
  question: string;
  /** The rebuttal's fields.challengeAnswer, or null when the specialist gave none. */
  answer: string | null;
  changed: boolean | null;
  changeReason: string | null;
  openingScore: number | null;
  revisedScore: number | null;
}

/** Each specialist's Red Team challenge paired with its rebuttal answer, in slot order. */
export function challengeExchanges(run: DebateRun): ChallengeExchange[] {
  const review = run.messages.find((message) => message.speaker === "red_team" && message.stage === "challenge")?.envelope;
  const list = (key: string): string[] => {
    const value = review?.fields[key];
    return Array.isArray(value) ? value : [];
  };
  const targets = list("challengeTarget");
  const statuses = list("challengeStatus");
  return SPECIALIST_ROLES.map((role) => {
    const slot = targets.indexOf(role);
    const opening = run.messages.find((message) => message.speaker === role && message.stage === "assessment")?.envelope;
    const rebuttal = run.messages.find((message) => message.speaker === role && message.stage === "rebuttal")?.envelope;
    const answer = text(rebuttal?.fields.challengeAnswer);
    return {
      role,
      challenged: slot >= 0 && statuses[slot] === "substantive",
      decision: list("challengeDecision")[slot] ?? "",
      score: list("challengeScore")[slot] ?? "",
      counterCase: list("challengeCounterCase")[slot] ?? "",
      question: list("challengeQuestion")[slot] ?? "",
      answer: answer && answer.toLowerCase() !== "unavailable" ? answer : null,
      changed: typeof rebuttal?.changed === "boolean" ? rebuttal.changed : null,
      changeReason: rebuttal?.changeReason ?? null,
      openingScore: opening ? getPrimaryScore(opening) : null,
      revisedScore: rebuttal ? getPrimaryScore(rebuttal) : null,
    };
  });
}

function reviewStatus(value: string): ChallengeReviewStatus | null {
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (key === "answered") return "answered";
  if (key === "weak" || key === "weakly answered" || key === "answered weakly") return "weak";
  if (key === "unanswered" || key === "not answered") return "unanswered";
  return null;
}

function namesSpecialist(value: string, role: SpecialistRole): boolean {
  const lower = value.toLowerCase();
  if (role === "vc") return /\bvcs?\b|\binvestors?\b/.test(lower);
  if (role === "engineer") return /\bengineer(?:s|ing)?\b|\bcto\b/.test(lower);
  return new RegExp(`\\b${role}s?\\b`).test(lower);
}

type ChallengeReview = { statuses: ChallengeReviewStatus[]; notes: string[]; formatted: string };

function readChallengeReview(
  run: DebateRun,
  fields: Record<string, unknown>,
): ChallengeReview | { ok: false; message: string } {
  const rawStatuses = stringList(fields.challengeReviewStatus);
  const notes = stringList(fields.challengeReviewNote);
  if (!rawStatuses || !notes || rawStatuses.length !== SPECIALIST_ROLES.length || notes.length !== SPECIALIST_ROLES.length) {
    return fail("challengeReviewStatus and challengeReviewNote must each list four entries in the order vc, customer, competitor, engineer.");
  }
  const statuses = rawStatuses.map(reviewStatus);
  if (statuses.some((status) => status == null)) {
    return fail("Each challengeReviewStatus must be answered, weak, or unanswered.");
  }
  const exchanges = challengeExchanges(run);
  for (const [index, exchange] of exchanges.entries()) {
    if (!exchange.challenged) continue;
    const label = ROLE_LABEL[exchange.role];
    const status = statuses[index]!;
    if (exchange.answer == null && status !== "unanswered") {
      return fail(`The ${label} rebuttal gave no challengeAnswer, so the Chair must mark that challenge unanswered.`);
    }
    if (exchange.answer != null && status === "unanswered") {
      return fail(`The ${label} rebuttal answered its challenge; mark it answered or weak.`);
    }
    if (status !== "answered") {
      const dimension = CHALLENGE_DIMENSIONS[exchange.role];
      if (!namesSpecialist(text(fields[dimension.reasonKey]), exchange.role)) {
        return fail(`The ${label} challenge was ${status}; ${dimension.reasonKey} must name the ${label} and address it.`);
      }
    }
  }
  const flagged = exchanges
    .map((exchange, index) => ({ exchange, status: statuses[index]! }))
    .filter(({ exchange, status }) => exchange.challenged && status !== "answered")
    .map(({ exchange, status }) => `${ROLE_LABEL[exchange.role]} (${status})`);
  const lines = [
    flagged.length > 0
      ? `Unanswered or weakly answered: ${flagged.join(", ")}.`
      : "Every Red Team challenge was answered.",
    ...exchanges.map((exchange, index) =>
      `${ROLE_LABEL[exchange.role]}: ${exchange.challenged ? statuses[index] : "not challenged"} — ${notes[index]}`),
  ];
  return { statuses: statuses as ChallengeReviewStatus[], notes, formatted: lines.join("\n") };
}

export function normalizeChairPayload(
  run: DebateRun,
  raw: string,
): { ok: true; raw: string; formatted: string } | { ok: false; message: string } {
  const gap = chairContextGap(run);
  if (gap) return fail(gap);
  let parsed: unknown;
  try {
    parsed = parseModelJson(raw);
  } catch {
    return fail("The model response was not valid JSON.");
  }
  if (!asRecord(parsed)) return fail("The model response must be a JSON object.");
  const shape = extractChairShape(parsed);
  if (!shape) return fail("The Chair response is missing structured fields.");
  const { record, fields, decision } = shape;
  if ("citations" in record || "sources" in record) {
    return fail("Generated citations are not accepted.");
  }

  const displayText = text(fields.displayVerdict);
  if (!(DISPLAY_VERDICTS as readonly string[]).includes(displayText)) {
    return fail("The Chair display verdict must be GO, PIVOT, or KILL.");
  }
  const display = displayText as DisplayVerdict;
  const fromLabel = readSharedLabel(text(record.positionLabel));
  const decisionVerdict = text(decision.verdict);
  if (fromLabel == null || (decisionVerdict !== "invest" && decisionVerdict !== "pivot" && decisionVerdict !== "pass")) {
    return fail("The Chair verdict is invalid or copies a VC position.");
  }
  const shared = sharedVerdictFor(display);
  if (fromLabel !== shared || decisionVerdict !== shared) {
    return fail("Structured Chair fields disagree with the formatted verdict.");
  }

  const confidence = integer(fields.confidence, 0, 100);
  const scoreFields = [
    ["Demand", "demand", "demandReason"],
    ["Buildability", "buildability", "buildabilityReason"],
    ["Fundability", "fundability", "fundabilityReason"],
    ["Defensibility", "defensibility", "defensibilityReason"],
  ] as const;
  const scores = scoreFields.map(([label, scoreKey, reasonKey]) => ({
    label,
    score: integer(fields[scoreKey], 0, 10),
    reason: text(fields[reasonKey]),
  }));
  if (confidence == null || scores.some((item) => item.score == null || item.reason.length < 8)) {
    return fail("Chair confidence or scores are missing or out of range.");
  }

  const brutalSummary = text(fields.brutalSummary);
  const strongestEvidence = text(fields.strongestEvidence);
  const strongestArgument = text(fields.strongestArgument);
  const outweighedArgument = text(fields.outweighedArgument);
  const weakestAssumption = text(fields.weakestAssumption);
  const biggestUnresolvedRisk = text(fields.biggestUnresolvedRisk);
  const whatChanged = text(fields.whatChanged);
  const evidenceWeighting = text(fields.evidenceWeighting);
  const finalNote = text(fields.finalNote);
  if (
    brutalSummary.length < 12 ||
    strongestEvidence.length < 12 ||
    strongestArgument.length < 8 ||
    outweighedArgument.length < 8 ||
    strongestArgument.toLowerCase() === outweighedArgument.toLowerCase() ||
    weakestAssumption.length < 8 ||
    biggestUnresolvedRisk.length < 8 ||
    whatChanged.length < 12 ||
    evidenceWeighting.length < 24 ||
    finalNote.length < 12
  ) {
    return fail("The Chair response is missing a required section.");
  }
  if (blindAverage(evidenceWeighting) || blindAverage(text(record.rationale))) {
    return fail("The Chair must not average specialist scores.");
  }
  if (contradictsFounder(run, `${whatChanged}\n${text(record.rationale)}\n${finalNote}`)) {
    return fail("The Chair invented or erased founder defense.");
  }

  const killRisks = stringList(fields.killRisks);
  if (!killRisks || killRisks.length !== 3) return fail("The Chair must list exactly three kill risks.");
  if (new Set(killRisks.map((risk) => risk.toLowerCase())).size !== 3) {
    return fail("Kill risks must be distinct.");
  }

  const debateChanged = fields.debateChanged;
  const changeSource = text(fields.changeSource);
  if (typeof debateChanged !== "boolean" || !(CHANGE_SOURCES as readonly string[]).includes(changeSource)) {
    return fail("The Chair must say whether the debate changed the conclusion.");
  }
  const source = changeSource as ChangeSource;
  if (!debateChanged) {
    if (source !== "none" || !/(?:did not change the conclusion|(?:the )?conclusion did not change)/i.test(whatChanged)) {
      return fail("Unchanged Chair reasoning must say the conclusion did not change.");
    }
  } else {
    const excerpt = text(fields.changeExcerpt);
    const matches = run.messages.some((message) => message.speaker === source &&
      speakerText(message).toLowerCase().includes(excerpt.toLowerCase()));
    if (source === "none" || excerpt.length < 8 || !matches) {
      return fail("Debate-change reasoning must quote a supplied contribution.");
    }
  }
  if (concessionAttributedToRole(whatChanged) && !Array.isArray(fields.concessionsCited)) {
    return fail("The Chair invented a concession.");
  }
  if (Array.isArray(fields.concessionsCited)) {
    for (const role of fields.concessionsCited) {
      if (typeof role !== "string" || roleChanged(run, role) !== true) {
        return fail("The Chair invented a concession.");
      }
    }
  }

  const review = readChallengeReview(run, fields);
  if ("ok" in review) return review;

  const participant = text(fields.testParticipant);
  const action = text(fields.testAction);
  const observable = text(fields.testObservable);
  const success = text(fields.testSuccess);
  const failure = text(fields.testFailure);
  const testDays = integer(fields.testDays, 1, 7);
  if (!participant || !action || !observable || !success || !failure || testDays == null) {
    return fail("The seven-day test needs a participant, action, observable result, and pass/fail threshold.");
  }
  const testText = `Within ${testDays} days, ask ${participant} to ${action}. Observe ${observable}. Success: ${success}. Failure: ${failure}.`;

  const doNotBuild = fields.doNotBuild === true;
  const workflow = text(fields.mvpWorkflow);
  const manual = text(fields.mvpManual);
  const mustWork = text(fields.mvpMustWork);
  const mvpHours = integer(fields.mvpHours, 0, 72);
  const disconfirmation = text(fields.disconfirmation);
  let mvpText = "";
  if (display === "KILL") {
    if (!doNotBuild || !text(fields.fatalObjection)) {
      return fail("KILL must name the fatal objection and tell the founder not to build.");
    }
    if (disconfirmation) {
      if (mvpHours == null || mvpHours < 1 || mvpHours > 72 || !/disconfirmation/i.test(disconfirmation)) {
        return fail("A KILL disconfirmation prototype must stay inside 72 hours.");
      }
      mvpText = `Do not build the product. Bounded disconfirmation prototype only, within ${mvpHours} hours: ${disconfirmation}`;
    } else {
      mvpText = "Do not build.";
    }
  } else if (mvpHours == null || mvpHours < 1 || !workflow || !manual || !mustWork) {
    return fail("The 72-hour MVP needs a trimmed workflow, a manual part, and what must work.");
  } else {
    mvpText = `Within ${mvpHours} hours, build only this workflow: ${workflow}. Manual: ${manual}. Must work: ${mustWork}.`;
  }

  const pivotDimension = text(fields.pivotDimension);
  const pivotDirection = text(decision.pivotDirection) || text(fields.pivotDirection);
  if (display === "PIVOT") {
    if (!(PIVOT_DIMENSIONS as readonly string[]).includes(pivotDimension) || pivotDirection.length < 12) {
      return fail("PIVOT must name the exact customer, product, wedge, or business-model change.");
    }
    if (!finalNote.includes(pivotDirection)) {
      return fail("The committee note must tell the founder the exact pivot.");
    }
  } else if (pivotDirection) {
    return fail("pivotDirection is only valid for PIVOT.");
  }
  if (display === "GO") {
    const reasons = ["goPain", "goBuildable", "goSwitch", "goRevenue", "goCompetition"].map((key) => text(fields[key]));
    if (reasons.some((reason) => reason.length < 12 || /^(unknown|none|n\/a|no evidence|unproven)$/i.test(reason))) {
      return fail("GO requires evidence-backed reasoning for pain, buildability, switching, revenue, and competition.");
    }
  }
  if (display === "KILL" && !/do not build|stop/i.test(finalNote)) {
    return fail("KILL must tell the founder not to build.");
  }

  const disagreements = stringList(decision.disagreements);
  const unresolvedRisks = stringList(decision.unresolvedRisks);
  const modelReasons = stringList(decision.decisiveReasons);
  const modelSteps = stringList(decision.nextSteps);
  if (!disagreements || !unresolvedRisks || !modelReasons || !modelSteps) {
    return fail("The Chair decision is incomplete.");
  }
  if (!unresolvedRiskCovers(biggestUnresolvedRisk, unresolvedRisks)) {
    return fail("The biggest unresolved risk must appear in the structured decision.");
  }
  const labels = latestSpecialistLabels(run);
  if (new Set(labels).size > 1) {
    const named = namedDisagreeingSpecialists(disagreements);
    if (named.length < 2) return fail("The Chair must resolve the specialists' disagreement.");
  }
  if (text(fields.formattedVerdict)) {
    const supplied = parseFormattedChair(text(fields.formattedVerdict));
    if (!supplied.ok || supplied.display !== display || supplied.confidence !== confidence) {
      return fail("Structured Chair fields disagree with the formatted verdict.");
    }
  }

  const assumptions = record.assumptions;
  if (!Array.isArray(assumptions)) return fail("The Chair response is missing assumptions.");
  const founderFact = founderLine(run);
  const goReasons = ["goPain", "goBuildable", "goSwitch", "goRevenue", "goCompetition"].map((key) => text(fields[key])).filter(Boolean);
  const decisiveReasons = display === "GO" ? goReasons : display === "KILL" ? [text(fields.fatalObjection), ...modelReasons] : [pivotDirection, ...modelReasons];
  const parts: ChairParts = {
    display,
    shared,
    confidence,
    scores: scores as ChairParts["scores"],
    brutalSummary,
    strongestEvidence,
    strongestArgument,
    outweighedArgument,
    weakestAssumption,
    biggestUnresolvedRisk,
    whatChanged,
    evidenceWeighting,
    killRisks,
    testText,
    mvpText,
    finalNote,
    founderLine: founderFact,
    ...(display === "PIVOT" ? { pivotDirection } : {}),
    assumptions: [],
    disagreements,
    unresolvedRisks,
    decisiveReasons,
    challengeReview: review.formatted,
  };
  const formatted = formatChairVerdict(parts);
  const checked = parseFormattedChair(formatted);
  if (!checked.ok || checked.display !== display || sharedVerdictFor(checked.display) !== shared) {
    return fail("Structured Chair fields disagree with the formatted verdict.");
  }

  const canonical = {
    summary: formatted,
    rationale: `The strongest argument was ${strongestArgument}. It outweighed ${outweighedArgument} because ${evidenceWeighting}`,
    assumptions,
    risks: killRisks,
    positionLabel: shared,
    fields: {
      ...fields,
      displayVerdict: display,
      confidence,
      formattedVerdict: formatted,
      doNotBuild: display === "KILL",
      challengeReviewStatus: review.statuses,
      challengeReviewNote: review.notes,
    },
    decision: {
      verdict: shared,
      decisiveReasons,
      disagreements,
      unresolvedRisks,
      nextSteps: [testText, mvpText],
      ...(display === "PIVOT" ? { pivotDirection } : {}),
    },
  };
  return { ok: true, raw: JSON.stringify(canonical), formatted };
}

export function chairDossier(run: DebateRun): string {
  const lines = [
    "CHAIR DOSSIER",
    "Judge only the founder brief below. Do not evaluate VC Gauntlet itself.",
    "Do not average scores. Do not translate VC INVEST, MAYBE, or PASS.",
    founderLine(run),
  ];
  for (const message of run.messages) {
    const envelope = message.envelope;
    const score = envelope?.vc
      ? ` openingOrRevisedScore ${envelope.vc.score} positionWas ${envelope.vc.investmentPosition}`
      : "";
    const changed = envelope?.changed == null ? "" : ` changed=${envelope.changed} because ${envelope.changeReason ?? ""}`;
    const questions = envelope && Array.isArray(envelope.fields.questions)
      ? ` questions ${envelope.fields.questions.join(" | ")}`
      : "";
    lines.push(
      `[${message.stage}] ${message.speaker}${score}${changed} position ${envelope?.positionLabel ?? "none"}: ${message.body}${questions}`,
    );
    for (const claim of envelope?.assumptions ?? []) {
      lines.push(`Claim (${claim.grounding}): ${claim.statement}`);
    }
  }
  lines.push("", "RED TEAM CHALLENGES AND ANSWERS");
  for (const exchange of challengeExchanges(run)) {
    const label = ROLE_LABEL[exchange.role];
    const { field } = SPECIALIST_SCORE_SPECS[exchange.role];
    if (!exchange.challenged) {
      lines.push(`${label}: no challenge was filed.`);
      continue;
    }
    lines.push(`${label} challenge on "${exchange.decision}" (${field}: ${exchange.score}): ${exchange.counterCase} Question: ${exchange.question}`);
    lines.push(`${label} answer: ${exchange.answer ?? "UNANSWERED: the rebuttal gave no challengeAnswer."}`);
    const scores = exchange.openingScore != null && exchange.revisedScore != null
      ? ` ${field} ${exchange.openingScore} -> ${exchange.revisedScore}.`
      : "";
    lines.push(`${label} rebuttal: changed=${exchange.changed ?? "unstated"} because ${exchange.changeReason ?? "no reason given"}.${scores}`);
  }
  return lines.join("\n");
}

function reject(run: DebateRun, error: DebateFailure): DebateResult {
  return { ok: false, error, value: failTurn(run, error) };
}

export async function runChairTurn(
  run: DebateRun,
  client: ModelClient | null,
  registry: RoleRegistry = sharedRegistry,
): Promise<DebateResult> {
  const gap = chairContextGap(run);
  if (gap) {
    return reject(run, {
      code: "incomplete_context",
      message: gap,
      phase: run.phase,
      role: "chair",
    });
  }
  const started = beginTurn(run, "chair");
  if (!started.ok || !started.value.lock) return started;
  const locked = started.value;
  const generated = await generateContribution(
    locked,
    "chair",
    "verdict",
    registry,
    client,
    chairDossier(locked),
  );
  if (!generated.ok) {
    return reject(locked, {
      code: generated.error.code,
      message: generated.error.message,
      phase: locked.phase,
      role: "chair",
    });
  }
  const normalized = normalizeChairPayload(locked, generated.raw);
  if (!normalized.ok) {
    return reject(locked, {
      code: "invalid_response",
      message: normalized.message,
      phase: locked.phase,
      role: "chair",
    });
  }
  return completeTurn(locked, normalized.raw);
}

export function chairRoleId(): RoleId {
  return "chair";
}
