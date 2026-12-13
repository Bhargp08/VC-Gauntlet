import type { ChairDecision, Claim, RoleEnvelope, RoleId, SpecialistRole } from "./contract";
import { isSpecialist, SPECIALIST_SCORE_SPECS } from "./contract";
import type { DebateFailure, DebateMessage, DebateRun, Phase } from "./debate";

type AgentMeta = {
  id: RoleId;
  label: string;
  short: string;
  icon: string;
  color: string;
  mandate: string;
};

const agentMeta: AgentMeta[] = [
  { id: "vc", label: "VC", short: "VC", icon: "◇", color: "#f1c46c", mandate: "Venture-scale opportunity" },
  { id: "customer", label: "Customer", short: "CU", icon: "◉", color: "#39c8bd", mandate: "Adoption and willingness to pay" },
  { id: "competitor", label: "Competitor", short: "CO", icon: "◈", color: "#f19758", mandate: "Market alternatives and defensibility" },
  { id: "engineer", label: "Engineer", short: "EN", icon: "⌘", color: "#69a8ff", mandate: "Technical feasibility" },
  { id: "red_team", label: "Red Team", short: "RT", icon: "✦", color: "#ed6c77", mandate: "Pressure-test the case" },
  { id: "chair", label: "Chair", short: "CH", icon: "♛", color: "#b794f4", mandate: "Synthesize a decision" },
];

const byId = Object.fromEntries(agentMeta.map((agent) => [agent.id, agent])) as Record<RoleId, AgentMeta>;

const SPECIALISTS = ["vc", "customer", "competitor", "engineer"] as const;
const pointKeys: Record<RoleId, string[]> = {
  vc: ["strongestInvestmentCase", "killShotQuestion", "marketSizeConcern", "first100Users", "defensibilityConcern", "oneLineVerdict"],
  customer: ["pain", "willingnessToPay", "workaround", "switchingCost", "adoptionBarrier"],
  competitor: ["incumbent", "crushPlan", "weakMoat", "copyabilityRisk", "distributionDisadvantage", "dangerousMove", "founderQuestion", "verdict"],
  engineer: ["dependencies", "operationalRisk", "firstBuild", "sequencing", "buildRisk"],
  red_team: ["biggestRiskWhy"],
  chair: ["strongestArgument", "outweighedArgument", "weakestAssumption", "brutalSummary", "evidenceWeighting", "finalNote"],
};
const riskKeys = ["biggestFundabilityRisk", "biggestRisk", "biggestUnresolvedRisk", "weakMoat", "buildRisk"];
const stageLabels = ["Brief", "Openings", "Red Team", "Rebuttals", "Founder Pause", "Verdict"] as const;

export type AgentStatus = "queued" | "working" | "completed" | "failed";
export type StageState = "done" | "running" | "waiting" | "failed";
export type Movement = "pending" | "held" | "changed" | "scored" | "none";

export type AssumptionView = {
  statement: string;
  grounding: string;
  evidenceNote: string | null;
};

export type WhyView = {
  report: string | null;
  points: string[];
  risk: string | null;
  assumptions: AssumptionView[];
  changes: string[];
};

export type AgentView = AgentMeta & {
  initialScore: number | null;
  finalScore: number | null;
  scale: number;
  initialPosition: string | null;
  finalPosition: string | null;
  /** A short sentence for display. positionLabel keeps its enum, which the debate logic compares. */
  positionSentence: string | null;
  delta: number | null;
  /** Reasoning printed with the opening assessment, kept separate from the rebuttal reason. */
  openingReason: string | null;
  /** The opening's own remaining scorecard points, in reading order, without the report or risk. */
  openingPoints: string[];
  /** Whether the specialist's own rebuttal says the challenge moved it. */
  changed: boolean | null;
  reason: string | null;
  status: AgentStatus;
  why: WhyView | null;
  movement: Movement;
};

export type SpecialistView = AgentView;
export type ChallengeView = {
  slot: number;
  challenger: AgentMeta;
  target: AgentView;
  decision: string | null;
  counterCase: string | null;
  response: string | null;
  responsePending: boolean;
};

export type ChallengeSlotStatus = "substantive" | "unavailable" | "legacy";
/** Every Red Team slot, including declined ones, so a recorded reason is never dropped. */
export type ChallengeSlotView = {
  slot: number;
  target: AgentView | null;
  status: ChallengeSlotStatus;
  /** The specialist's own conclusion, quoted by the Red Team. */
  decision: string | null;
  /** The challenged score as recorded, e.g. "adoptionScore 40/100". Never a proposed score. */
  scoreLabel: string | null;
  counterCase: string | null;
  evidence: string | null;
  /** The one question the specialist must answer in its rebuttal. */
  question: string | null;
  /** The Red Team's own reason when it filed no challenge for this slot. */
  reason: string | null;
  response: string | null;
  /** The rebuttal's direct answer to the question, when it gave one. */
  answer: string | null;
  responsePending: boolean;
};

/** The single decision the Red Team judged most wrong across the committee. */
export type BiggestRiskView = {
  target: AgentView | null;
  decision: string | null;
  why: string | null;
};

export type VerdictDetail = {
  display: string | null;
  verdict: "invest" | "pivot" | "pass" | null;
  confidence: number | null;
  brutalSummary: string | null;
  strongestEvidence: string | null;
  strongestArgument: string | null;
  outweighedArgument: string | null;
  weakestAssumption: string | null;
  biggestUnresolvedRisk: string | null;
  whatChanged: string | null;
  changeSource: string | null;
  evidenceWeighting: string | null;
  finalNote: string | null;
  fatalObjection: string | null;
  pivotDimension: string | null;
  pivotDirection: string | null;
  doNotBuild: boolean;
  debateChanged: boolean | null;
  nextSteps: string[];
  killRisks: string[];
};
export type RebuttalView = {
  agent: AgentView;
  targeted: boolean;
  response: string | null;
  pending: boolean;
};
export type StageView = { label: (typeof stageLabels)[number]; state: StageState };
export type FounderExchange = { question: string; response: string | null };

export type CommitteeView = {
  idea: string;
  customer: string;
  phase: Phase | "brief";
  failure: DebateFailure | null;
  stages: StageView[];
  agents: AgentView[];
  specialists: AgentView[];
  challenges: ChallengeView[];
  challengeSlots: ChallengeSlotView[];
  biggestRisk: BiggestRiskView | null;
  rebuttals: RebuttalView[];
  prompts: Array<{ label: string; target: AgentMeta }>;
  verdict: string | null;
  confidence: number | null;
  summary: string | null;
  radar: Array<{ label: string; value: number; max: number; reason: string | null }> | null;
  verdictDetail: VerdictDetail | null;
  decisionCards: Array<{ title: string; content: string }>;
  killRisks: string[] | null;
  stats: Array<{ label: string; value: string }>;
  founderExchanges: FounderExchange[];
  network: {
    nodes: Array<AgentMeta & { x: number; y: number }>;
    edges: Array<{ target: string; slot: number; label: string; path: string; labelX: number; labelY: number }>;
  };
};

export function ignoreStaleUpdate(
  activeId: string | null,
  token: number,
  responseToken: number,
  incomingId: string | undefined,
): boolean {
  if (token !== responseToken) return true;
  if (!activeId || !incomingId || activeId !== incomingId) return true;
  return false;
}

function envelope(run: DebateRun, role: RoleId, stage: DebateMessage["stage"]): RoleEnvelope | undefined {
  return run.messages.find((message) => message.speaker === role && message.stage === stage && message.envelope)?.envelope;
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.trim() !== "unavailable" ? value.trim() : null;
}

function numberValue(envelopeValue: RoleEnvelope | undefined, key: string): number | null {
  const value = envelopeValue?.fields[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Slots that used to be phrased as questions now hold statements, so their labels follow. */
const LABEL_OVERRIDES: Record<string, string> = {
  killShotQuestion: "Must prove",
  founderQuestion: "Must prove",
  unansweredQuestion: "Still unresolved",
};

function labelFor(key: string): string {
  if (LABEL_OVERRIDES[key]) return LABEL_OVERRIDES[key];
  const spaced = key.replace(/([A-Z])/g, " $1").replace(/^./, (char) => char.toUpperCase());
  return spaced;
}

function claimView(claim: Claim): AssumptionView | null {
  const statement = claim.statement?.trim();
  if (!statement) return null;
  return {
    statement,
    grounding: claim.grounding,
    evidenceNote: claim.evidenceNote?.trim() || null,
  };
}

function pointsFrom(source: RoleEnvelope | undefined, report: string | null, risk: string | null): string[] {
  if (!source) return [];
  const seen = new Set<string>();
  const points: string[] = [];
  const add = (label: string, value: string | null) => {
    if (!value || value === report || value === risk || seen.has(value)) return;
    seen.add(value);
    points.push(`${label}: ${value}`);
  };
  for (const key of pointKeys[source.role]) add(labelFor(key), textValue(source.fields[key]));
  if (source.role === "red_team") {
    stringList(source.fields.challengeDecision).forEach((decision, index) => {
      const counterCase = stringList(source.fields.challengeCounterCase)[index];
      add(`Challenged decision ${index + 1}`, textValue(decision));
      add(`Counter-case ${index + 1}`, textValue(counterCase));
    });
  }
  if (source.role === "chair" && source.decision) {
    source.decision.decisiveReasons.forEach((reason, index) => add(`Decisive reason ${index + 1}`, reason.trim() || null));
  }
  add("Summary", source.summary.trim() || null);
  return points;
}

function riskFrom(source: RoleEnvelope | undefined): string | null {
  if (!source) return null;
  for (const key of riskKeys) {
    const value = textValue(source.fields[key]);
    if (value) return value;
  }
  if (source.role === "chair") {
    const unresolved = source.decision?.unresolvedRisks.find((risk) => risk.trim());
    if (unresolved) return unresolved.trim();
  }
  return source.risks.find((risk) => risk.trim())?.trim() ?? null;
}

function changesFrom(source: RoleEnvelope | undefined): string[] {
  if (!source || source.role !== "chair") return [];
  const changes: string[] = [];
  const whatChanged = textValue(source.fields.whatChanged);
  const excerpt = textValue(source.fields.changeExcerpt);
  const changeSource = textValue(source.fields.changeSource);
  if (whatChanged) changes.push(whatChanged);
  if (excerpt) changes.push(excerpt);
  if (changeSource && changeSource !== "none") changes.push(`Recorded source: ${changeSource}`);
  if (source.fields.debateChanged === false) changes.push("The recorded debate did not change the conclusion.");
  return changes;
}

function whyFrom(sources: Array<RoleEnvelope | undefined>): WhyView | null {
  const present = sources.filter((source): source is RoleEnvelope => Boolean(source));
  if (present.length === 0) return null;
  const report = present.map((source) => textValue(source.fields.report) ?? textValue(source.rationale)).find(Boolean) ?? null;
  const risk = present.map(riskFrom).find(Boolean) ?? null;
  const points = present.flatMap((source) => pointsFrom(source, report, risk));
  const uniquePoints = [...new Set(points)];
  const assumptions = present.flatMap((source) => source.assumptions.map(claimView).filter((claim): claim is AssumptionView => Boolean(claim)));
  const changes = present.flatMap(changesFrom);
  return { report, points: uniquePoints, risk, assumptions, changes };
}

function movementFor(initialScore: number | null, finalScore: number | null, opening: RoleEnvelope | undefined, rebuttal: RoleEnvelope | undefined): Movement {
  if (!opening) return "none";
  if (!rebuttal) return "pending";
  if (initialScore != null && finalScore != null) return "scored";
  return opening.positionLabel === rebuttal.positionLabel ? "held" : "changed";
}

function statusFor(run: DebateRun, role: RoleId, complete: boolean): AgentStatus {
  if (run.failure?.role === role) return "failed";
  if (run.lock?.role === role) return "working";
  return complete ? "completed" : "queued";
}

/** A prose field that only repeats the enum is not a sentence: MAYBE, PASS, NOT_A_THREAT. */
function readsAsSentence(value: string): boolean {
  if (value.includes("_")) return false;
  if (value === value.toUpperCase()) return false;
  return value.split(/\s+/).filter(Boolean).length >= 4;
}

/** The opening's own first prose sentence, used when a sentence field came back as a label. */
function openingSentence(source: RoleEnvelope | undefined): string | null {
  if (!source) return null;
  for (const candidate of [textValue(source.fields.report), textValue(source.rationale), textValue(source.summary)]) {
    if (!candidate) continue;
    const sentence = candidate.replace(/^[-\s]+/, "").split(/(?<=[.!?])\s/)[0]?.trim();
    if (sentence && readsAsSentence(sentence)) return sentence;
  }
  return null;
}

/**
 * The opening's scorecard fields as plain sentences: no slot names, and nothing that
 * repeats the take printed above the list.
 */
function openingPointList(
  opening: RoleEnvelope | undefined,
  reason: string | null,
  phrase: string | null,
): string[] {
  const points = pointsFrom(opening, reason, riskFrom(opening))
    .filter((point) => !point.startsWith("Summary: "))
    .map((point) => {
      const separator = point.indexOf(": ");
      return separator > 0 ? point.slice(separator + 2).trim() : point;
    })
    .filter((point) => point.length > 0 && point !== phrase);
  return [...new Set(points)];
}

/**
 * Each agent already writes a human sentence; lead with that instead of the enum label.
 * VC and Competitor keep an enum positionLabel, so their sentence lives in a field the
 * model occasionally fills with the label itself; then fall back to the opening's prose.
 */
function sentenceFor(source: RoleEnvelope | undefined): string | null {
  if (!source) return null;
  if (source.role !== "vc" && source.role !== "competitor") return null;
  const written = source.role === "vc" ? textValue(source.fields.oneLineVerdict) : textValue(source.fields.verdict);
  if (written && readsAsSentence(written)) return written;
  return openingSentence(source);
}

function specialist(run: DebateRun, id: SpecialistRole): AgentView {
  const opening = envelope(run, id, "assessment");
  const rebuttal = envelope(run, id, "rebuttal");
  const source = SPECIALIST_SCORE_SPECS[id];
  const initialScore = numberValue(opening, source.field);
  const finalScore = numberValue(rebuttal, source.field);
  const rebuttalExpected = run.phase === "rebuttals" || run.phase === "founder" || run.phase === "verdict" || run.phase === "complete";
  const complete = rebuttalExpected ? Boolean(rebuttal) : Boolean(opening);
  const openingReason = textValue(opening?.fields.report) ?? textValue(opening?.rationale);
  const phrase = sentenceFor(opening) ?? opening?.positionLabel ?? null;
  return {
    ...byId[id],
    initialScore,
    finalScore,
    scale: source.max,
    initialPosition: opening?.positionLabel ?? null,
    finalPosition: rebuttal?.positionLabel ?? null,
    positionSentence: phrase,
    delta: initialScore == null || finalScore == null ? null : finalScore - initialScore,
    openingReason,
    openingPoints: openingPointList(opening, openingReason, phrase),
    changed: typeof rebuttal?.changed === "boolean" ? rebuttal.changed : null,
    reason: rebuttal?.changeReason?.trim() || rebuttal?.rationale?.trim() || null,
    status: statusFor(run, id, complete || Boolean(opening)),
    why: whyFrom([opening, rebuttal]),
    movement: movementFor(initialScore, finalScore, opening, rebuttal),
  };
}

function edgeLabel(agent: AgentView): string {
  if (agent.movement === "pending" || agent.movement === "none") return "pending";
  if (agent.delta != null) return `${agent.delta > 0 ? "+" : ""}${agent.delta}`;
  if (agent.movement === "held") return "held";
  if (agent.movement === "changed") return "changed";
  return "pending";
}

function stagesFor(run: DebateRun | null): StageView[] {
  if (!run?.id) return stageLabels.map((label, index) => ({ label, state: index === 0 ? "running" : "waiting" }));
  const current = run.phase === "complete" ? stageLabels.length : { assessments: 1, challenge: 2, rebuttals: 3, founder: 4, verdict: 5 }[run.phase];
  return stageLabels.map((label, index) => {
    if (run.failure && index === current) return { label, state: "failed" };
    if (index < current) return { label, state: "done" };
    if (index === current) return { label, state: "running" };
    return { label, state: "waiting" };
  });
}

function challengeSlotsFor(run: DebateRun, specialists: AgentView[]): ChallengeSlotView[] {
  const review = envelope(run, "red_team", "challenge");
  if (!review) return [];
  const targets = stringList(review.fields.challengeTarget);
  const statuses = stringList(review.fields.challengeStatus);
  const decisions = stringList(review.fields.challengeDecision);
  const scoreFields = stringList(review.fields.challengeScoreField);
  const scores = stringList(review.fields.challengeScore);
  const counterCases = stringList(review.fields.challengeCounterCase);
  const evidence = stringList(review.fields.challengeEvidence);
  const questions = stringList(review.fields.challengeQuestion);
  const declined = stringList(review.fields.challengeUnavailable);
  const slotFor = (slot: number, targetId: string, status: ChallengeSlotStatus): ChallengeSlotView => {
    const target = specialists.find((agent) => agent.id === targetId) ?? null;
    const rebuttal = target ? envelope(run, target.id as SpecialistRole, "rebuttal") : undefined;
    const substantive = status === "substantive";
    const score = substantive ? textValue(scores[slot]) : null;
    const scoreField = substantive ? textValue(scoreFields[slot]) : null;
    return {
      slot,
      target,
      status,
      decision: substantive ? textValue(decisions[slot]) : null,
      scoreLabel: score && scoreField ? `${scoreField} ${score}` : null,
      counterCase: substantive ? textValue(counterCases[slot]) : null,
      evidence: substantive ? textValue(evidence[slot])?.replaceAll("_", " ") ?? null : null,
      question: substantive ? textValue(questions[slot]) : null,
      reason: substantive ? null : textValue(declined[slot]),
      response: rebuttal?.summary ?? null,
      answer: textValue(rebuttal?.fields.challengeAnswer),
      responsePending: !rebuttal,
    };
  };
  if (targets.length === 0) {
    return stringList(review.fields.targetedRoles)
      .filter((id): id is SpecialistRole => isSpecialist(id as RoleId))
      .map((id, slot) => slotFor(slot, id, "legacy"));
  }
  return targets.map((targetId, slot) => {
    const unavailable = statuses[slot] === "unavailable" || targetId === "unavailable" || !isSpecialist(targetId as RoleId);
    return slotFor(slot, targetId, unavailable ? "unavailable" : "substantive");
  });
}

function challengesFor(slots: ChallengeSlotView[]): ChallengeView[] {
  return slots
    .filter((slot): slot is ChallengeSlotView & { target: AgentView } => slot.status !== "unavailable" && slot.target != null)
    .map((slot) => ({
      slot: slot.slot,
      challenger: byId.red_team,
      target: slot.target,
      decision: slot.status === "legacy" ? null : slot.decision,
      counterCase: slot.counterCase,
      response: slot.response,
      responsePending: slot.responsePending,
    }));
}

function biggestRiskFrom(run: DebateRun, specialists: AgentView[]): BiggestRiskView | null {
  const review = envelope(run, "red_team", "challenge");
  const targetId = textValue(review?.fields.biggestRiskTarget);
  if (!review || !targetId) return null;
  return {
    target: specialists.find((agent) => agent.id === roleFrom(targetId)) ?? null,
    decision: textValue(review.fields.biggestRiskDecision),
    why: textValue(review.fields.biggestRiskWhy),
  };
}

function roleFrom(value: string): RoleId | null {
  const key = value.trim().toLowerCase();
  return (SPECIALISTS as readonly string[]).includes(key) ? key as RoleId : null;
}

export function verdictDetailFrom(run: DebateRun | null): VerdictDetail | null {
  const chair = run ? envelope(run, "chair", "verdict") : undefined;
  const decision = chair?.decision ?? null;
  if (!chair || !decision) return null;
  const field = (key: string) => textValue(chair.fields[key]);
  return {
    display: field("displayVerdict") ?? decision.verdict.toUpperCase(),
    verdict: decision.verdict,
    confidence: numberValue(chair, "confidence"),
    brutalSummary: field("brutalSummary"),
    strongestEvidence: field("strongestEvidence"),
    strongestArgument: field("strongestArgument"),
    outweighedArgument: field("outweighedArgument"),
    weakestAssumption: field("weakestAssumption"),
    biggestUnresolvedRisk: field("biggestUnresolvedRisk"),
    whatChanged: field("whatChanged"),
    changeSource: field("changeSource"),
    evidenceWeighting: field("evidenceWeighting"),
    finalNote: field("finalNote"),
    fatalObjection: field("fatalObjection"),
    pivotDimension: field("pivotDimension"),
    pivotDirection: decision.pivotDirection ?? field("pivotDirection"),
    doNotBuild: chair.fields.doNotBuild === true,
    debateChanged: typeof chair.fields.debateChanged === "boolean" ? chair.fields.debateChanged : null,
    nextSteps: decision.nextSteps.filter((step) => step.trim()),
    killRisks: stringList(chair.fields.killRisks),
  };
}

function founderExchanges(messages: DebateMessage[]): FounderExchange[] {
  const exchanges: FounderExchange[] = [];
  for (const message of messages) {
    if (message.speaker === "founder" && message.stage === "founder") {
      exchanges.push({ question: message.body, response: null });
      continue;
    }
    if (message.stage !== "founder_response") continue;
    const response = message.envelope?.summary || message.body;
    const open = exchanges.find((exchange) => exchange.response == null);
    if (open) open.response = response;
    else exchanges.push({ question: "", response });
  }
  return exchanges;
}

function elapsed(messages: DebateMessage[]): string {
  const stamps = messages.map((message) => Date.parse(message.createdAt)).filter((stamp) => Number.isFinite(stamp));
  if (stamps.length < 2) return "—";
  const seconds = Math.max(0, Math.round((stamps[stamps.length - 1] - stamps[0]) / 1000));
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function radarFrom(chair: RoleEnvelope | undefined): CommitteeView["radar"] {
  if (!chair) return null;
  const dimensions = ["demand", "buildability", "fundability", "defensibility"] as const;
  const values = dimensions.map((key) => numberValue(chair, key));
  if (values.some((value) => value == null)) return null;
  return dimensions.map((key, index) => ({
    label: key[0].toUpperCase() + key.slice(1),
    value: values[index] as number,
    max: 10,
    reason: textValue(chair.fields[`${key}Reason`]),
  }));
}

function decisionCards(decision: ChairDecision | null | undefined): Array<{ title: string; content: string }> {
  if (!decision) return [];
  const cards = [
    ["Strengths", decision.decisiveReasons.filter(Boolean).join(" · ")],
    ["Weaknesses", decision.unresolvedRisks.filter(Boolean).join(" · ")],
    ["Biggest disagreement", decision.disagreements.find(Boolean) ?? ""],
    ["Recommended pivot", decision.verdict === "pivot" ? decision.pivotDirection ?? "" : ""],
    ["Next experiment", decision.nextSteps.filter(Boolean).join(" · ")],
  ] as const;
  return cards.filter(([, content]) => content.trim()).map(([title, content]) => ({ title, content }));
}

export function toCommitteeView(run: DebateRun | null): CommitteeView {
  const specialists = run ? SPECIALISTS.map((id) => specialist(run, id)) : SPECIALISTS.map((id) => specialist(emptyRun(), id));
  const active = run ?? emptyRun();
  const chair = envelope(active, "chair", "verdict");
  const decision = chair?.decision ?? null;
  const challengeSlots = challengeSlotsFor(active, specialists);
  const challenges = challengesFor(challengeSlots);
  const redComplete = Boolean(envelope(active, "red_team", "challenge"));
  const chairComplete = Boolean(decision);
  const agents: AgentView[] = [
    ...specialists,
    {
      ...byId.red_team,
      initialScore: null,
      finalScore: null,
      scale: 0,
      initialPosition: redComplete ? envelope(active, "red_team", "challenge")?.positionLabel ?? null : null,
      finalPosition: null,
      positionSentence: null,
      delta: null,
      openingReason: null,
      openingPoints: [],
      changed: null,
      reason: null,
      status: statusFor(active, "red_team", redComplete),
      why: whyFrom([envelope(active, "red_team", "challenge")]),
      movement: "none",
    },
    {
      ...byId.chair,
      initialScore: null,
      finalScore: null,
      scale: 0,
      initialPosition: decision ? decision.verdict.toUpperCase() : null,
      finalPosition: decision ? decision.verdict.toUpperCase() : null,
      positionSentence: null,
      delta: null,
      openingReason: null,
      openingPoints: [],
      changed: null,
      reason: null,
      status: statusFor(active, "chair", chairComplete),
      why: whyFrom([chair]),
      movement: "none",
    },
  ];
  const edges = challenges.map((challenge) => {
    const x = 160 + specialists.findIndex((agent) => agent.id === challenge.target.id) * 150;
    return {
      target: challenge.target.id,
      slot: challenge.slot,
      label: edgeLabel(challenge.target),
      path: `M310 54 Q ${x} 86 ${x} ${118}`,
      labelX: (310 + x) / 2,
      labelY: 86,
    };
  });
  return {
    idea: active.brief.idea,
    customer: active.brief.targetCustomer,
    phase: active.id ? active.phase : "brief",
    failure: active.failure,
    stages: stagesFor(run?.id ? run : null),
    agents,
    specialists,
    challenges,
    challengeSlots,
    biggestRisk: biggestRiskFrom(active, specialists),
    rebuttals: specialists.map((agent) => {
      const response = envelope(active, agent.id as SpecialistRole, "rebuttal");
      return { agent, targeted: challenges.some((challenge) => challenge.target.id === agent.id),
        response: response?.summary ?? null, pending: !response };
    }),
    prompts: [
      { label: "Is the market big enough?", target: byId.vc },
      { label: "Will customers pay?", target: byId.customer },
      { label: "Can incumbents copy this?", target: byId.competitor },
      { label: "Can this actually be built?", target: byId.engineer },
    ],
    verdict: decision ? decision.verdict.toUpperCase() : null,
    confidence: numberValue(chair, "confidence"),
    summary: chair?.summary ?? null,
    radar: radarFrom(chair),
    verdictDetail: verdictDetailFrom(active.id ? active : null),
    decisionCards: decisionCards(decision),
    killRisks: chair && Array.isArray(chair.fields.killRisks) ? stringList(chair.fields.killRisks) : null,
    stats: [
      { label: "Model calls", value: String(active.messages.filter((message) => message.envelope).length) },
      { label: "Elapsed time", value: elapsed(active.messages) },
    ],
    founderExchanges: founderExchanges(active.messages),
    network: {
      nodes: [{ ...byId.red_team, x: 310, y: 45 }, ...specialists.map((agent, index) => ({ ...agent, x: 160 + index * 150, y: 150 }))],
      edges,
    },
  };
}

function emptyRun(): DebateRun {
  return {
    id: "",
    brief: { idea: "", problem: "", targetCustomer: "", solution: "", businessModel: "", traction: "", founderEvidence: "" },
    messages: [],
    phase: "assessments",
    lock: null,
    failure: null,
    verdictRequested: false,
  };
}

function message(id: string, speaker: RoleId, stage: DebateMessage["stage"], body: string, roleEnvelope: RoleEnvelope, createdAt: string): DebateMessage {
  return { id, speaker, stage, body, envelope: roleEnvelope, createdAt };
}

function spec(
  role: SpecialistRole,
  stage: "assessment" | "rebuttal",
  positionLabel: string,
  fields: Record<string, string | number>,
  summary: string,
  changeReason: string | null,
  rationale = summary,
  changed = stage === "rebuttal",
): RoleEnvelope {
  return {
    schemaVersion: 1,
    role,
    stage,
    summary,
    rationale,
    assumptions: stage === "assessment" && role === "vc"
      ? [{ statement: "Clinic leaders already budget for audit preparation.", grounding: "assumption" }]
      : [],
    risks: role === "engineer" ? ["Evidence normalization may slip the first delivery."] : [],
    positionLabel,
    changed: stage === "rebuttal" && changed,
    changeReason,
    fields,
    decision: null,
    vc: null,
    competitor: null,
  };
}

const time = "2026-10-10T20:";
const decision: ChairDecision = {
  verdict: "pivot",
  decisiveReasons: ["A clear wedge in a regulated workflow", "Founders can reach early adopters"],
  disagreements: ["The committee differs on whether the buyer feels urgency before compliance pressure."],
  unresolvedRisks: ["Prove renewal after the first compliance cycle", "Show a repeatable channel outside the founder network"],
  nextSteps: [
    "Run a seven-day paid concierge pilot with three clinics: the compliance lead brings one upcoming audit, you produce the notice by hand, and success is two clinics agreeing to a paid second cycle.",
    "Ship a 72-hour MVP that drafts one state's preliminary notice from a single job record; filing stays manual, and only the draft and its deadline alert must work.",
  ],
  pivotDirection: "Start with clinic compliance teams, not general practice operations.",
};

export const demoRun: DebateRun = {
  id: "demo-run",
  brief: {
    idea: "A compliance copilot that turns clinical notes into audit-ready evidence.",
    problem: "Independent clinics lose time preparing for audits.",
    targetCustomer: "Operations leaders at independent clinics",
    solution: "An evidence workflow that connects notes to audit requirements.",
    businessModel: "Per-clinic subscription",
    traction: "",
    founderEvidence: "",
  },
  phase: "complete",
  lock: null,
  failure: null,
  verdictRequested: true,
  messages: [
    message("a1", "vc", "assessment", "The pain is credible, but the market needs a sharper wedge.", spec("vc", "assessment", "MAYBE", { score: 84, report: "The pain is real, but the buyer and the wedge are still too broad for a venture check.", strongestInvestmentCase: "Audit prep is budgeted and recurring.", biggestFundabilityRisk: "The category may stay a feature inside an EHR.", killShotQuestion: "Renewal after the first audit is still unproven.", oneLineVerdict: "Real pain, but the buyer is too broad for a venture check." }, "The pain is credible, but the market needs a sharper wedge.", null), `${time}00:00.000Z`),
    message("a2", "customer", "assessment", "Operators would pay if this removes the audit scramble.", spec("customer", "assessment", "Operators would trial this beside a scheduled audit.", { adoptionScore: 80, report: "Operators would trial this if it removes the week before an audit.", pain: "Audit week consumes the operations lead.", willingnessToPay: "A subscription is plausible only beside a scheduled audit." }, "Operators would pay if this removes the audit scramble.", null), `${time}00:18.000Z`),
    message("a3", "competitor", "assessment", "Incumbents can bundle this unless the workflow becomes sticky.", spec("competitor", "assessment", "WATCH", { threatScore: 60, report: "An EHR suite can ship a shallow checklist unless the evidence workflow is hard to copy.", incumbent: "The clinic's current EHR suite", crushPlan: "Bundle a checklist into the existing chart.", weakMoat: "A document export is easy to copy.", verdict: "An EHR vendor ships this checklist in a sprint." }, "Incumbents can bundle this unless the workflow becomes sticky.", null), `${time}00:34.000Z`),
    message("a4", "engineer", "assessment", "The integration path is feasible with a narrow first connector.", spec("engineer", "assessment", "One connector is buildable; normalization is the hard part.", { feasibilityScore: 80, report: "A narrow connector is buildable; normalizing evidence across systems is the hard part.", dependencies: "One EHR export is enough for a pilot.", buildRisk: "Evidence normalization can swallow the first release." }, "The integration path is feasible with a narrow first connector.", null), `${time}00:51.000Z`),
    message("r1", "red_team", "challenge", "Each opening decision rests on an audit calendar rather than a buyer who has paid.", {
      schemaVersion: 1,
      role: "red_team",
      stage: "challenge",
      summary: "Each opening decision rests on an audit calendar rather than a buyer who has paid.",
      rationale: "The Red Team challenged each specialist's conclusion and score with a concrete counter-case.",
      assumptions: [{ statement: "A scheduled audit is not the same as a budget owner.", grounding: "assumption" }],
      risks: ["The committee may be scoring a calendar event as a market."],
      positionLabel: "challenge",
      changed: null,
      changeReason: null,
      fields: {
        report: "Each opening decision rests on an audit calendar rather than a buyer who has paid.",
        challengeStatus: ["substantive", "substantive", "substantive", "substantive"],
        challengeTarget: ["vc", "customer", "competitor", "engineer"],
        challengeDecision: [
          "Real pain, but the buyer is too broad for a venture check.",
          "Operators would pay if this removes the audit scramble.",
          "An EHR vendor ships this checklist in a sprint.",
          "The integration path is feasible with a narrow first connector.",
        ],
        challengeScoreField: ["score", "adoptionScore", "threatScore", "feasibilityScore"],
        challengeScore: ["84/100", "80/100", "60/100", "80/100"],
        challengeCounterCase: [
          "Audit prep is a once-a-year project fee, so a clinic that buys before its audit has no reason to renew afterwards and the revenue never compounds.",
          "The operations lead already absorbs audit week with overtime and a shared checklist, so the subscription competes with a sunk cost rather than a felt budget line.",
          "The EHR vendor already holds the chart and the audit export, so it ships a checklist tab and every clinic gets it free inside the contract it already pays.",
          "Each clinic's EHR exports evidence in a different shape, so the one connector covers a fraction of pilots and normalization work lands before any clinic can use it.",
        ],
        challengeEvidence: ["assumption", "assumption", "assumption", "assumption"],
        challengeEvidenceNote: ["none", "none", "none", "none"],
        challengeQuestion: [
          "What makes a clinic pay again after its first audit has passed?",
          "Which clinic has paid, or committed budget, before an audit date was set?",
          "What does the startup hold that the EHR vendor cannot ship in its own chart?",
          "How many pilot clinics does the first connector actually cover?",
        ],
        challengeUnavailable: ["unavailable", "unavailable", "unavailable", "unavailable"],
        competitorAngle: "incumbent_response",
        biggestRiskTarget: "customer",
        biggestRiskDecision: "Operators would pay if this removes the audit scramble.",
        biggestRiskWhy: "Every other decision assumes a paying clinic, and the only support for one is interest expressed before an audit.",
      },
      decision: null,
      vc: null,
      competitor: null,
    }, `${time}01:05.000Z`),
    message("b1", "vc", "rebuttal", "The initial market is narrower than the headline TAM suggests.", spec("vc", "rebuttal", "MAYBE", { score: 71, report: "The rebuttal narrows the buyer to compliance leads and cuts the score.", strongestInvestmentCase: "Compliance leads already feel the pain.", biggestFundabilityRisk: "Renewal after the audit is unproven.", challengeAnswer: "Renewal is unproven: only clinics facing a recurring audit cycle would pay twice, which narrows the buyer and cuts the score." }, "The initial market is narrower than the headline TAM suggests.", "The initial wedge is smaller than the headline market."), `${time}01:25.000Z`),
    message("b2", "customer", "rebuttal", "The proof is strongest when tied to a scheduled compliance event.", spec("customer", "rebuttal", "Payment only holds when an audit date is already booked.", { adoptionScore: 60, report: "Payment is plausible only when an audit date is already on the calendar.", challengeAnswer: "No clinic has paid yet; payment is plausible only when an audit date is already booked." }, "The proof is strongest when tied to a scheduled compliance event.", "Urgency depends on a concrete audit deadline."), `${time}01:41.000Z`),
    message("b3", "competitor", "rebuttal", "Workflow depth can protect the wedge, but it must arrive quickly.", spec("competitor", "rebuttal", "WATCH", { threatScore: 70, report: "The bundling threat is higher once the first workflow is only an export.", challengeAnswer: "Nothing yet: the evidence workflow must hold audit history the EHR does not store, and it does not today." }, "Workflow depth can protect the wedge, but it must arrive quickly.", "The bundling threat grew after the challenge."), `${time}01:59.000Z`),
    message("b4", "engineer", "rebuttal", "The connector scope still holds at a narrow first integration.", spec("engineer", "rebuttal", "One connector is buildable; normalization is the hard part.", { feasibilityScore: 80, report: "The pilot is limited to clinics on the one supported EHR, so the build plan is unchanged.", challengeAnswer: "The pilot is scoped to clinics on the one supported EHR." }, "The connector scope still holds at a narrow first integration.", "Pilots are limited to clinics on the supported EHR, so the original estimate stands.", "The connector scope still holds at a narrow first integration.", false), `${time}02:05.000Z`),
    message("c1", "chair", "verdict", "PIVOT: prove a paid compliance wedge before pursuing the broader operations platform.", {
      schemaVersion: 1,
      role: "chair",
      stage: "verdict",
      summary: "PIVOT: prove a paid compliance wedge before pursuing the broader operations platform.",
      rationale: "The pain is specific enough to test, but the current buyer and wedge are too broad.",
      assumptions: [],
      risks: [],
      positionLabel: "PIVOT",
      changed: null,
      changeReason: null,
      fields: {
        report: "Prove a paid compliance wedge before expanding into clinic operations.",
        confidence: 76,
        demand: 7,
        demandReason: "Audit preparation is a recurring, budgeted obligation rather than a discretionary purchase.",
        buildability: 7,
        buildabilityReason: "One export connector and a document workflow are enough for a pilot; normalization is the real work.",
        fundability: 5,
        fundabilityReason: "A per-project fee starts small, and renewal after the first audit is unproven.",
        defensibility: 4,
        defensibilityReason: "The workflow is specific but an EHR suite can bundle a shallow checklist into its chart, and the Competitor's answer named no asset the EHR lacks.",
        brutalSummary: "A real compliance obligation with an unproven buyer: sell the deadline, not the operations platform.",
        strongestEvidence: "The operations lead already loses the week before an audit, and the brief names the exact workflow involved.",
        strongestArgument: "Compliance deadlines are dated and unavoidable, so urgency does not have to be manufactured.",
        outweighedArgument: "A per-clinic operations platform for independent practices.",
        weakestAssumption: "That clinics will pay per project rather than absorb audit prep into existing headcount.",
        evidenceWeighting: "The Red Team's separation of interest from payment carried more weight than the openings' market estimate because the brief records no paid buyer.",
        whatChanged: "The VC and customer scores fell after the Red Team separated interest from payment.",
        debateChanged: true,
        changeSource: "red_team",
        changeExcerpt: "Interest before an audit is not willingness to pay.",
        biggestUnresolvedRisk: "Prove renewal after the first compliance cycle",
        pivotDimension: "customer",
        pivotDirection: "Start with clinic compliance teams, not general practice operations.",
        finalNote: "Do not expand into clinic operations yet. Start with clinic compliance teams, not general practice operations.",
        challengeReviewStatus: ["answered", "answered", "weak", "answered"],
        challengeReviewNote: [
          "The VC conceded renewal is unproven and narrowed the buyer.",
          "The Customer admitted no clinic has paid and tied payment to a booked audit.",
          "The Competitor named no asset the EHR vendor cannot ship.",
          "The Engineer scoped pilots to the supported EHR.",
        ],
        killRisks: [
          "The audit trigger may not create recurring urgency.",
          "Large EHR vendors can bundle a shallow version.",
          "Evidence normalization may slow initial delivery.",
        ],
      },
      decision,
      vc: null,
      competitor: null,
    }, `${time}02:36.000Z`),
  ],
};

export const demoRunWithoutOptionalScores: DebateRun = {
  ...demoRun,
  messages: demoRun.messages.map((entry) => entry.envelope && (entry.speaker === "customer" || entry.speaker === "engineer")
    ? {
      ...entry,
      envelope: {
        ...entry.envelope,
        fields: Object.fromEntries(Object.entries(entry.envelope.fields).filter(([key]) => key !== "adoptionScore" && key !== "feasibilityScore")),
      },
    }
    : entry),
};
