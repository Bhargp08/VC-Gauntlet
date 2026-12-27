import type { IdeaBrief } from "./brief";
import {
  SPECIALIST_ROLES,
  SPECIALIST_SCORE_SPECS,
  boundedScore,
  computeLedgerEntries,
  getPrimaryScore,
  isSpecialist,
  ledgerDeductionTotal,
  matchResolutions,
  parseContribution,
  type ContributionStage,
  type LedgerEntry,
  type OpeningComparison,
  type RoleEnvelope,
  type RoleId,
  type SpecialistRole,
} from "./contract";

export type Phase =
  | "assessments"
  | "challenge"
  | "rebuttals"
  | "founder"
  | "verdict"
  | "complete";

export interface DebateFailure {
  code:
    | "overlap"
    | "duplicate"
    | "premature_verdict"
    | "wrong_phase"
    | "incomplete"
    | "invalid_response"
    | "missing_credentials"
    | "provider_failure"
    | "timeout"
    | "role_not_configured"
    | "incomplete_context";
  message: string;
  phase?: Phase;
  role?: RoleId;
}

export interface DebateMessage {
  id: string;
  speaker: RoleId | "founder";
  stage: ContributionStage | "founder";
  body: string;
  envelope?: RoleEnvelope;
  createdAt: string;
}

export interface RejectionDiagnostic {
  role: RoleId;
  stage: ContributionStage | null;
  reason: string;
  raw: string;
}

export interface DebateRun {
  id: string;
  brief: IdeaBrief;
  messages: DebateMessage[];
  phase: Phase;
  lock: { role: RoleId; stage: ContributionStage } | null;
  failure: DebateFailure | null;
  verdictRequested: boolean;
  debug?: { rejections: RejectionDiagnostic[] };
}

export interface DebateContext {
  brief: IdeaBrief;
  messages: DebateMessage[];
  phase: Phase;
  verdictRequested: boolean;
}

export type DebateResult =
  | { ok: true; value: DebateRun }
  | { ok: false; error: DebateFailure; value: DebateRun };

function failure(
  run: DebateRun,
  error: DebateFailure,
): DebateResult {
  return { ok: false, error, value: run };
}

function id(): string {
  return crypto.randomUUID();
}

export function createRun(brief: IdeaBrief): DebateRun {
  return {
    id: id(),
    brief: { ...brief },
    messages: [],
    phase: "assessments",
    lock: null,
    failure: null,
    verdictRequested: false,
  };
}

export function contextSnapshot(run: DebateRun): DebateContext {
  return {
    brief: { ...run.brief },
    messages: run.messages.map((message) => ({ ...message })),
    phase: run.phase,
    verdictRequested: run.verdictRequested,
  };
}

function stageFor(phase: Phase): ContributionStage | null {
  if (phase === "assessments") return "assessment";
  if (phase === "challenge") return "challenge";
  if (phase === "rebuttals") return "rebuttal";
  if (phase === "founder") return "founder_response";
  if (phase === "verdict") return "verdict";
  return null;
}

function hasContribution(run: DebateRun, role: RoleId, stage: ContributionStage): boolean {
  return run.messages.some(
    (message) => message.speaker === role && message.stage === stage && message.envelope,
  );
}

function specialistsDone(run: DebateRun, stage: ContributionStage): boolean {
  return SPECIALIST_ROLES.every((role) => hasContribution(run, role, stage));
}

/** The role's opening assessment position and primary score, for deriving an omitted rebuttal changed flag. */
export function openingComparisonFor(run: DebateRun, role: RoleId): OpeningComparison | null {
  const opening = run.messages.find((message) => message.speaker === role && message.stage === "assessment");
  if (!opening?.envelope) return null;
  return { positionLabel: opening.envelope.positionLabel, score: getPrimaryScore(opening.envelope) };
}

/**
 * The run's deduction ledger, derived on demand from the stored Red Team challenge message —
 * nothing is persisted on DebateRun itself. Before the Red Team turn is recorded this is
 * always empty, which is exactly the point: the ledger becomes available the moment that
 * turn is stored, with no separate "compute and attach" step.
 */
export function ledgerFor(run: DebateRun, role?: RoleId): LedgerEntry[] {
  const message = run.messages.find((item) => item.speaker === "red_team" && item.stage === "challenge");
  const entries = computeLedgerEntries(message?.envelope ?? null);
  return role ? entries.filter((entry) => entry.targetRole === role) : entries;
}

/** Whether the model's own rebuttal resolution for this entry structurally recovers it. */
export function ledgerEntryRecovered(run: DebateRun, entry: LedgerEntry): boolean {
  const rebuttal = run.messages.find(
    (item) => item.speaker === entry.targetRole && item.stage === "rebuttal",
  );
  const resolutions = rebuttal?.envelope?.ledgerResolutions ?? [];
  return matchResolutions([entry], resolutions).get(entry.id)?.recovered ?? false;
}

export function unrecoveredLedgerEntries(run: DebateRun): LedgerEntry[] {
  return ledgerFor(run).filter((entry) => !ledgerEntryRecovered(run, entry));
}

/**
 * Human-readable ledger block for the Chair's and the verdict chat's context: per challenged
 * agent, its opening score, each entry's flaw type/anchor/points and recovery outcome, and the
 * final (rescored or unchanged) score actually recorded in its rebuttal. Ledger movement is
 * reported here for the Chair's reasoning only — it is never itself a "debate changed" event.
 */
export function ledgerDossier(run: DebateRun): string {
  const entries = ledgerFor(run);
  if (entries.length === 0) {
    return "DEDUCTION LEDGER\n(No challenge or contradiction priced a deduction against any agent this run.)";
  }
  const byRole = new Map<SpecialistRole, LedgerEntry[]>();
  for (const entry of entries) {
    byRole.set(entry.targetRole, [...(byRole.get(entry.targetRole) ?? []), entry]);
  }
  const lines = ["DEDUCTION LEDGER"];
  for (const [role, roleEntries] of byRole) {
    const opening = openingComparisonFor(run, role);
    const rebuttal = run.messages.find((item) => item.speaker === role && item.stage === "rebuttal");
    const finalScore = rebuttal?.envelope ? getPrimaryScore(rebuttal.envelope) : opening?.score ?? null;
    lines.push(
      `${role}: opening ${opening?.score ?? "none"}, final ${finalScore ?? "none"}, unrecovered total ${ledgerDeductionTotal(roleEntries.filter((entry) => !ledgerEntryRecovered(run, entry)))}.`,
    );
    for (const entry of roleEntries) {
      const outcome = ledgerEntryRecovered(run, entry) ? "recovered" : "unrecovered";
      lines.push(`  - id ${entry.id}; flawType ${entry.flawType}; points ${entry.points}; anchor "${entry.anchor}"; ${outcome}.`);
    }
  }
  return lines.join("\n");
}

export function requiredStagesComplete(run: DebateRun): boolean {
  return (
    specialistsDone(run, "assessment") &&
    hasContribution(run, "red_team", "challenge") &&
    specialistsDone(run, "rebuttal")
  );
}

function nextPhase(run: DebateRun): Phase {
  if (run.phase === "assessments" && specialistsDone(run, "assessment")) return "challenge";
  if (run.phase === "challenge" && hasContribution(run, "red_team", "challenge")) {
    return "rebuttals";
  }
  if (run.phase === "rebuttals" && specialistsDone(run, "rebuttal")) return "founder";
  if (run.phase === "verdict" && hasContribution(run, "chair", "verdict")) return "complete";
  return run.phase;
}

export function beginTurn(run: DebateRun, role: RoleId): DebateResult {
  if (run.lock) {
    return failure(run, {
      code: "overlap",
      message: "A generation is already in progress.",
      phase: run.phase,
      role: run.lock.role,
    });
  }
  if (run.failure) {
    return failure(run, {
      code: "incomplete",
      message: "Retry the failed step before starting another generation.",
      phase: run.phase,
      role: run.failure.role,
    });
  }
  const stage = stageFor(run.phase);
  if (!stage || run.phase === "complete") {
    return failure(run, {
      code: "wrong_phase",
      message: "This debate is not accepting another generation.",
      phase: run.phase,
    });
  }
  if (run.phase === "assessments" && (!isSpecialist(role) || hasContribution(run, role, stage))) {
    return failure(run, {
      code: hasContribution(run, role, "assessment") ? "duplicate" : "wrong_phase",
      message: hasContribution(run, role, "assessment")
        ? "That assessment is already recorded."
        : "Only the four specialists open the debate.",
      phase: run.phase,
      role,
    });
  }
  if (run.phase === "challenge" && role !== "red_team") {
    return failure(run, {
      code: "wrong_phase",
      message: "Red Team challenges only after the opening assessments.",
      phase: run.phase,
      role,
    });
  }
  if (run.phase === "rebuttals" && (!isSpecialist(role) || hasContribution(run, role, "rebuttal"))) {
    return failure(run, {
      code: hasContribution(run, role, "rebuttal") ? "duplicate" : "wrong_phase",
      message: hasContribution(run, role, "rebuttal")
        ? "That rebuttal is already recorded."
        : "Only the four specialists rebut the challenge.",
      phase: run.phase,
      role,
    });
  }
  if (run.phase === "founder" && role === "chair") {
    return failure(run, {
      code: "wrong_phase",
      message: "The Chair waits for an explicit verdict request.",
      phase: run.phase,
      role,
    });
  }
  if (run.phase === "verdict") {
    if (!run.verdictRequested || role !== "chair") {
      return failure(run, {
        code: "premature_verdict",
        message: "The Chair runs only after an explicit verdict request.",
        phase: run.phase,
        role,
      });
    }
  }
  return {
    ok: true,
    value: { ...run, lock: { role, stage } },
  };
}

export function completeTurn(run: DebateRun, raw: string): DebateResult {
  if (!run.lock) {
    return failure(run, {
      code: "wrong_phase",
      message: "No generation is waiting to be recorded.",
      phase: run.phase,
    });
  }
  const { role, stage } = run.lock;
  if (stage === "verdict_chat") {
    return failure(run, { code: "wrong_phase", message: "Chair chat is separate from the debate record.", role });
  }
  if (hasContribution(run, role, stage) && stage !== "founder_response") {
    return failure(run, {
      code: "duplicate",
      message: "That contribution is already recorded.",
      phase: run.phase,
      role,
    });
  }
  const opening = stage === "rebuttal" && isSpecialist(role) ? openingComparisonFor(run, role) : undefined;
  const parsed = parseContribution(role, stage, raw, opening);
  if (!parsed.ok) {
    const error: DebateFailure = {
      code: "invalid_response",
      message: parsed.error.message,
      phase: run.phase,
      role,
    };
    return { ok: false, error, value: failTurn(run, error) };
  }
  if (stage === "rebuttal" && (role === "customer" || role === "engineer")) {
    const opening = run.messages.find((item) => item.speaker === role && item.stage === "assessment");
    const initial = opening?.envelope ? getPrimaryScore(opening.envelope) : null;
    const revised = getPrimaryScore(parsed.value);
    const positionDiffers = opening?.envelope && opening.envelope.positionLabel !== parsed.value.positionLabel;
    const scoreDiffers = initial !== null && revised !== null && initial !== revised;
    if ((parsed.value.changed === false && (positionDiffers || scoreDiffers)) ||
        (initial !== null && revised !== null && parsed.value.changed !== !!(positionDiffers || scoreDiffers))) {
      const error: DebateFailure = {
        code: "invalid_response",
        message: "The revised score and position must agree with the changed flag.",
        phase: run.phase,
        role,
      };
      return { ok: false, error, value: failTurn(run, error) };
    }
  }
  if (stage === "rebuttal" && isSpecialist(role)) {
    const entries = ledgerFor(run, role);
    if (entries.length > 0) {
      const opening = openingComparisonFor(run, role);
      const revisedScore = getPrimaryScore(parsed.value);
      if (opening && opening.score !== null && revisedScore !== null) {
        const matched = matchResolutions(entries, parsed.value.ledgerResolutions ?? []);
        const unrecovered = entries.filter((entry) => !matched.get(entry.id)?.recovered);
        const bound = boundedScore(opening.score, unrecovered);
        if (bound !== null && revisedScore > bound) {
          const error: DebateFailure = {
            code: "invalid_response",
            message: "The revised score exceeds the ledger's unrecovered deduction bound.",
            phase: run.phase,
            role,
          };
          return { ok: false, error, value: failTurn(run, error) };
        }
      }
    }
  }
  if (stage === "founder_response" && isSpecialist(role)) {
    const latest = [...run.messages].reverse().find((item) => item.speaker === role && item.envelope);
    const field = SPECIALIST_SCORE_SPECS[role].field;
    const scored = [...run.messages].reverse().find((item) => item.speaker === role &&
      item.envelope && getPrimaryScore(item.envelope) !== null);
    if ((latest?.envelope && latest.envelope.positionLabel !== parsed.value.positionLabel) ||
        (field in parsed.value.fields && parsed.value.fields[field] !== scored?.envelope?.fields[field])) {
      const error: DebateFailure = { code: "invalid_response", message: "A founder response cannot revise the specialist's score or position.", phase: run.phase, role };
      return { ok: false, error, value: failTurn(run, error) };
    }
  }
  if (stage === "challenge") {
    const targeted = parsed.value.fields.targetedRoles;
    const assessments = new Set(
      run.messages
        .filter((message) => message.stage === "assessment")
        .map((message) => message.speaker),
    );
    if (
      !Array.isArray(targeted) ||
      targeted.some((item) => !assessments.has(item as SpecialistRole))
    ) {
      const error: DebateFailure = {
        code: "invalid_response",
        message: "Red Team must challenge roles that already assessed the idea.",
        phase: run.phase,
        role,
      };
      return { ok: false, error, value: failTurn(run, error) };
    }
  }
  const message: DebateMessage = {
    id: id(),
    speaker: role,
    stage,
    body: parsed.value.summary,
    envelope: parsed.value,
    createdAt: new Date().toISOString(),
  };
  const recorded = { ...run };
  delete recorded.debug;
  const next: DebateRun = {
    ...recorded,
    messages: [...run.messages, message],
    lock: null,
    failure: null,
  };
  next.phase = nextPhase(next);
  return { ok: true, value: next };
}

export function attachRejectionDebug(run: DebateRun, rejections: RejectionDiagnostic[]): DebateRun {
  return { ...run, debug: { rejections } };
}

export function publicDebateRun<T extends { debug?: unknown }>(run: T): Omit<T, "debug"> {
  const copy = { ...run };
  delete copy.debug;
  return copy;
}

export function failTurn(run: DebateRun, error: DebateFailure): DebateRun {
  return {
    ...run,
    lock: null,
    failure: { ...error, phase: error.phase ?? run.phase, role: error.role ?? run.lock?.role },
  };
}

export function retryTurn(run: DebateRun): DebateResult {
  if (run.lock) {
    return failure(run, {
      code: "overlap",
      message: "Wait for the current generation before retrying.",
      phase: run.phase,
    });
  }
  if (!run.failure) {
    return failure(run, {
      code: "wrong_phase",
      message: "There is no failed step to retry.",
      phase: run.phase,
    });
  }
  return { ok: true, value: { ...run, failure: null } };
}

export function addFounderInput(run: DebateRun, text: string): DebateResult {
  const body = text.trim();
  if (!body) {
    return failure(run, {
      code: "invalid_response",
      message: "Enter a question or piece of evidence.",
      phase: run.phase,
    });
  }
  if (run.lock) {
    return failure(run, {
      code: "overlap",
      message: "Wait for the current generation before sending another message.",
      phase: run.phase,
    });
  }
  if (run.phase !== "founder") {
    return failure(run, {
      code: "wrong_phase",
      message: "Founder questions open after the rebuttals.",
      phase: run.phase,
    });
  }
  if (run.failure) {
    return failure(run, {
      code: "incomplete",
      message: "Resolve the failed step before continuing.",
      phase: run.phase,
    });
  }
  const message: DebateMessage = {
    id: id(),
    speaker: "founder",
    stage: "founder",
    body,
    createdAt: new Date().toISOString(),
  };
  return {
    ok: true,
    value: { ...run, messages: [...run.messages, message], failure: null },
  };
}

export function requestVerdict(run: DebateRun): DebateResult {
  if (run.lock) {
    return failure(run, {
      code: "overlap",
      message: "Wait for the current generation before requesting a verdict.",
      phase: run.phase,
    });
  }
  if (run.phase === "complete" || hasContribution(run, "chair", "verdict")) {
    return failure(run, {
      code: "duplicate",
      message: "A verdict is already recorded.",
      phase: run.phase,
    });
  }
  if (!requiredStagesComplete(run) || run.phase === "assessments" || run.phase === "challenge" || run.phase === "rebuttals") {
    return failure(run, {
      code: "premature_verdict",
      message: "The Chair cannot run before assessments, the challenge, and rebuttals finish.",
      phase: run.phase,
    });
  }
  if (run.failure) {
    return failure(run, {
      code: "incomplete",
      message: "Retry the failed contribution before requesting a verdict.",
      phase: run.phase,
    });
  }
  return {
    ok: true,
    value: {
      ...run,
      phase: "verdict",
      verdictRequested: true,
      failure: null,
    },
  };
}

export function renderContext(context: DebateContext): string {
  const lines = [
    "FOUNDER BRIEF",
    `Idea: ${context.brief.idea}`,
    `Problem: ${context.brief.problem}`,
    `Target customer: ${context.brief.targetCustomer}`,
    `Solution: ${context.brief.solution}`,
    `Business model: ${context.brief.businessModel}`,
  ];
  if (context.brief.traction) lines.push(`Traction (founder-provided): ${context.brief.traction}`);
  if (context.brief.founderEvidence) {
    lines.push(`Founder evidence: ${context.brief.founderEvidence}`);
  }
  lines.push("", "DISCUSSION SO FAR");
  if (context.messages.length === 0) lines.push("(none)");
  for (const message of context.messages) {
    lines.push(`[${message.stage}] ${message.speaker} (source ${message.id}): ${message.body}`);
    if (message.envelope?.positionLabel) {
      lines.push(`Position: ${message.envelope.positionLabel}`);
    }
    if (message.envelope && isSpecialist(message.envelope.role)) {
      const score = getPrimaryScore(message.envelope);
      if (score !== null) {
        const { field, max } = SPECIALIST_SCORE_SPECS[message.envelope.role];
        lines.push(`Primary score (${field}): ${score}/${max}`);
      }
      if (message.envelope.stage === "assessment") {
        lines.push(`Assessment reasoning: ${message.envelope.rationale}`);
        message.envelope.risks.forEach((risk, index) => {
          lines.push(`${index === 0 ? "Biggest risk" : "Risk"}: ${risk}`);
        });
      }
    }
    for (const claim of message.envelope?.assumptions ?? []) {
      lines.push(`Claim (${claim.grounding}): ${claim.statement}${claim.evidenceNote ? ` Evidence note: ${claim.evidenceNote}` : ""}`);
    }
    if (message.envelope) {
      lines.push(`Recorded envelope: ${JSON.stringify(message.envelope)}`);
    }
  }
  return lines.join("\n");
}
