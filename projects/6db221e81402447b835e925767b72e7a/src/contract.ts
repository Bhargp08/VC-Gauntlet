import { isNearIdentical } from "./textMatch";

export const SCHEMA_VERSION = 1 as const;

export const ROLE_IDS = [
  "vc",
  "customer",
  "competitor",
  "engineer",
  "red_team",
  "chair",
] as const;

export type RoleId = (typeof ROLE_IDS)[number];

export const SPECIALIST_ROLES = [
  "vc",
  "customer",
  "competitor",
  "engineer",
] as const;

export type SpecialistRole = (typeof SPECIALIST_ROLES)[number];

export const SPECIALIST_SCORE_SPECS = {
  vc: { field: "score", max: 100 },
  competitor: { field: "threatScore", max: 100 },
  customer: { field: "adoptionScore", max: 100 },
  engineer: { field: "feasibilityScore", max: 100 },
} as const;

export const FLAW_TYPES = [
  "unsupported_load_bearing_claim",
  "verified_contradiction",
  "mislabeled_evidence",
  "tripwire",
] as const;

export type FlawType = (typeof FLAW_TYPES)[number];

/**
 * Points per flaw type, from the Agent Specs v2 design document (not otherwise present in
 * this repo — see the Step 0 audit on Track E). The model classifies a flaw; it never
 * proposes a point value. Introduced by Track E as a single named constant.
 */
export const FLAW_POINTS: Record<FlawType, number> = {
  unsupported_load_bearing_claim: 15,
  verified_contradiction: 20,
  mislabeled_evidence: 25,
  tripwire: 10,
};

/** Cumulative cap on deductions priced against one agent in one run. */
export const LEDGER_CAP = 40;

export type LedgerSource = "challenge" | "contradiction";

/** One code-priced deduction against a specialist's score, computed from a verified Red Team flaw. */
export interface LedgerEntry {
  id: string;
  targetRole: SpecialistRole;
  flawType: FlawType;
  anchor: string;
  points: number;
  supportsScore: boolean;
  source: LedgerSource;
}

export const RESOLUTION_TYPES = ["corrected_claim", "evidence_upgrade", "conceded_rescore"] as const;
export type ResolutionType = (typeof RESOLUTION_TYPES)[number];

/** A specialist's rebuttal-time attempt to recover one ledger entry's points. */
export interface LedgerResolution {
  entryId: string;
  type: ResolutionType;
  correctedClaim?: string;
  relabeledGrounding?: "assumption" | "unknown";
  evidenceNote?: string;
  claimWithdrawn?: boolean;
}

export const CONTRIBUTION_STAGES = [
  "assessment",
  "challenge",
  "rebuttal",
  "founder_response",
  "verdict",
  "verdict_chat",
] as const;

export type ContributionStage = (typeof CONTRIBUTION_STAGES)[number];

export const VC_POSITIONS = ["INVEST", "MAYBE", "PASS"] as const;
export type VcPosition = (typeof VC_POSITIONS)[number];

export const COMPETITOR_STANCES = ["NOT_A_THREAT", "COPYABLE_FEATURE", "REAL_WEDGE"] as const;
export type CompetitorStance = (typeof COMPETITOR_STANCES)[number];

export const CHAIR_VERDICTS = ["invest", "pivot", "pass"] as const;
export type ChairVerdict = (typeof CHAIR_VERDICTS)[number];

export const GROUNDINGS = [
  "founder_provided",
  "supported_evidence",
  "assumption",
  "unknown",
] as const;

export type Grounding = (typeof GROUNDINGS)[number];

export interface Claim {
  statement: string;
  grounding: Grounding;
  evidenceNote?: string;
}

export type FieldValue = string | number | boolean | string[];
export type RoleFields = Record<string, FieldValue>;

export interface ChairDecision {
  verdict: ChairVerdict;
  decisiveReasons: string[];
  disagreements: string[];
  unresolvedRisks: string[];
  nextSteps: string[];
  pivotDirection?: string;
}

export interface VcScorecard {
  score: number;
  investmentPosition: VcPosition;
  strongestInvestmentCase: string;
  biggestFundabilityRisk: string;
  marketSizeConcern: string;
  first100Users: string;
  defensibilityConcern: string;
  killShotQuestion: string;
  oneLineVerdict: string;
}

export interface CompetitorScorecard {
  threatScore: number;
  stance: CompetitorStance;
  incumbent: string;
  crushPlan: string;
  weakMoat: string;
  copyabilityRisk: string;
  distributionDisadvantage: string;
  dangerousMove: string;
  founderQuestion: string;
  verdict: string;
}

export interface RoleEnvelope {
  schemaVersion: typeof SCHEMA_VERSION;
  role: RoleId;
  stage: ContributionStage;
  summary: string;
  rationale: string;
  assumptions: Claim[];
  risks: string[];
  positionLabel: string;
  changed: boolean | null;
  changeReason: string | null;
  fields: RoleFields;
  decision: ChairDecision | null;
  vc: VcScorecard | null;
  competitor: CompetitorScorecard | null;
  /** Rebuttal-time ledger-entry recovery attempts. Optional so existing fixtures built without it still typecheck. */
  ledgerResolutions?: LedgerResolution[];
}

/** The opening position and primary score to compare a rebuttal against, when deriving an omitted changed flag. */
export interface OpeningComparison {
  positionLabel: string;
  score: number | null;
}

export interface RoleSlot {
  id: RoleId;
  label: string;
  mandate: string;
}

export const ROLE_SLOTS: readonly RoleSlot[] = [
  {
    id: "vc",
    label: "VC",
    mandate: "Evaluate venture-scale business potential.",
  },
  {
    id: "customer",
    label: "Customer",
    mandate: "Evaluate whether the target customer would adopt this.",
  },
  {
    id: "competitor",
    label: "Competitor",
    mandate: "Attack the submitted idea as the strongest incumbent.",
  },
  {
    id: "engineer",
    label: "Engineer",
    mandate: "Evaluate feasibility and build complexity.",
  },
  {
    id: "red_team",
    label: "Red Team",
    mandate: "Challenge specific arguments from the opening assessments.",
  },
  {
    id: "chair",
    label: "Committee Chair",
    mandate: "Synthesize the debate into Invest, Pivot, or Pass.",
  },
];

export interface ContractError {
  code:
    | "invalid_response"
    | "role_not_configured"
    | "missing_credentials"
    | "provider_failure"
    | "timeout";
  message: string;
  reason?: string;
}

export type ParseResult =
  | { ok: true; value: RoleEnvelope }
  | { ok: false; error: ContractError };

export interface RoleRegistry {
  instructions(role: RoleId): string | null;
  register(role: RoleId, instructions: string): void;
}

export function createRoleRegistry(
  initial: Partial<Record<RoleId, string>> = {},
): RoleRegistry {
  const stored = new Map<RoleId, string>();
  for (const role of ROLE_IDS) {
    const text = initial[role];
    if (text && text.trim()) stored.set(role, text.trim());
  }
  return {
    instructions(role) {
      return stored.get(role) ?? null;
    },
    register(role, instructions) {
      const text = instructions.trim();
      if (!text) {
        throw new Error("Role instructions cannot be empty.");
      }
      stored.set(role, text);
    },
  };
}

export function isSpecialist(role: RoleId): role is SpecialistRole {
  return (SPECIALIST_ROLES as readonly string[]).includes(role);
}

/** Missing scores stay missing so UI adapters can display position changes. */
export function getPrimaryScore(
  envelope: Pick<RoleEnvelope, "role" | "stage" | "fields">,
): number | null {
  if (!isSpecialist(envelope.role) ||
      (envelope.stage !== "assessment" && envelope.stage !== "rebuttal")) return null;
  const { field, max } = SPECIALIST_SCORE_SPECS[envelope.role];
  const score = envelope.fields[field];
  return typeof score === "number" && Number.isInteger(score) && score >= 0 && score <= max
    ? score
    : null;
}

export function isChairVerdict(value: string): value is ChairVerdict {
  return (CHAIR_VERDICTS as readonly string[]).includes(value);
}

export function isVcPosition(value: string): value is VcPosition {
  return (VC_POSITIONS as readonly string[]).includes(value);
}

export function isCompetitorStance(value: string): value is CompetitorStance {
  return (COMPETITOR_STANCES as readonly string[]).includes(value);
}

export function chairVerdictFromVcPosition(_position: VcPosition): null {
  return null;
}

function invalid(message: string, reason?: string): ParseResult {
  return {
    ok: false,
    error: {
      code: "invalid_response",
      message: reason ? `${reason}: ${message}` : message,
      ...(reason ? { reason } : {}),
    },
  };
}

function shown(value: unknown): string {
  if (value === undefined) return "missing";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function requiredString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim();
}

/**
 * Recovers a rebuttal's changed flag from the shapes the model actually produces:
 * a real JSON boolean, the strings "true"/"false", or the same value nested under
 * fields. Never invents a decision from scores or prose itself; when this returns
 * null, parseContribution may still derive the flag from the model's own reported
 * score and position delta against its opening assessment — see deriveChangedFlag.
 */
function readChangedFlag(record: Record<string, unknown>, fields: RoleFields): boolean | null {
  const candidates: unknown[] = [record.changed];
  if (!("changed" in record) && "changed" in fields) candidates.push(fields.changed);
  for (const value of candidates) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
  }
  return null;
}

function readChangeReason(record: Record<string, unknown>, fields: RoleFields): string | null {
  const top = requiredString(record, "changeReason");
  if (top) return top;
  const nested = fields.changeReason;
  return typeof nested === "string" && nested.trim() ? nested.trim() : null;
}

/**
 * Derives an omitted rebuttal's changed flag from the model's own reported score and
 * position against its opening assessment: true if either differs, false only if
 * both match. This fills a true omission only — a flag the model did supply is read
 * by readChangedFlag() first and never reaches here, and a supplied flag that
 * contradicts this same delta is still rejected by the existing per-role guards.
 * Returns null when there is no opening to compare against, so the omitted-flag
 * rejection stands. changeReason is never derived here or anywhere else: inventing
 * the specialist's stated reason for a change is the fabrication this guards against.
 */
function deriveChangedFlag(
  opening: OpeningComparison | null | undefined,
  positionLabel: string,
  revisedScore: number | null,
): boolean | null {
  if (!opening) return null;
  const positionDiffers = opening.positionLabel !== positionLabel;
  const scoreDiffers =
    opening.score !== null && revisedScore !== null && opening.score !== revisedScore;
  return positionDiffers || scoreDiffers;
}

function specialistRoleFrom(value: string): SpecialistRole | null {
  const key = value.trim().toLowerCase();
  return (SPECIALIST_ROLES as readonly string[]).includes(key) ? (key as SpecialistRole) : null;
}

/**
 * Computes this run's deduction ledger from the Red Team's stored challenge envelope alone:
 * one entry per substantive, flaw-classified slot, plus a contradiction entry when the
 * contradiction block verified and was priced (fields.contradictionPriceable). A slot that
 * came back unavailable, or whose flaw classification didn't verify, produces no entry.
 * supportsScore false still produces an entry, priced at zero, so the record is visible even
 * when it carries no deduction. The model never supplies a point value; points come only
 * from FLAW_POINTS.
 */
export function computeLedgerEntries(envelope: RoleEnvelope | null | undefined): LedgerEntry[] {
  if (!envelope || envelope.role !== "red_team" || envelope.stage !== "challenge") return [];
  const fields = envelope.fields;
  const status = Array.isArray(fields.challengeStatus) ? fields.challengeStatus : [];
  const target = Array.isArray(fields.challengeTarget) ? fields.challengeTarget : [];
  const anchor = Array.isArray(fields.challengeAnchor) ? fields.challengeAnchor : [];
  const flawTypeList = Array.isArray(fields.challengeFlawType) ? fields.challengeFlawType : [];
  const supportsList = Array.isArray(fields.challengeSupportsScore) ? fields.challengeSupportsScore : [];
  const entries: LedgerEntry[] = [];
  for (let i = 0; i < SPECIALIST_ROLES.length; i += 1) {
    if (status[i] !== "substantive") continue;
    const role = specialistRoleFrom(String(target[i] ?? ""));
    const flaw = String(flawTypeList[i] ?? "");
    if (!role || !(FLAW_TYPES as readonly string[]).includes(flaw)) continue;
    const supportsScore = String(supportsList[i] ?? "").toLowerCase() === "true";
    const flawType = flaw as FlawType;
    entries.push({
      id: `${role}:challenge`,
      targetRole: role,
      flawType,
      anchor: String(anchor[i] ?? ""),
      points: supportsScore ? FLAW_POINTS[flawType] : 0,
      supportsScore,
      source: "challenge",
    });
  }
  if (fields.contradictionPriceable === true) {
    const role = specialistRoleFrom(
      typeof fields.contradictionTarget === "string" ? fields.contradictionTarget : "",
    );
    const contradictionAnchor =
      typeof fields.contradictionAnchor === "string" ? fields.contradictionAnchor : "";
    if (role && contradictionAnchor) {
      // No double pricing: a challenge slot already priced against this same role with a
      // substantially overlapping anchor means the contradiction is the same flaw, not a
      // second one.
      const alreadyPriced = entries.some(
        (entry) => entry.targetRole === role && isNearIdentical(entry.anchor, contradictionAnchor),
      );
      if (!alreadyPriced) {
        const supportsScore = fields.contradictionSupportsScore === true;
        entries.push({
          id: `${role}:contradiction`,
          targetRole: role,
          flawType: "verified_contradiction",
          anchor: contradictionAnchor,
          points: supportsScore ? FLAW_POINTS.verified_contradiction : 0,
          supportsScore,
          source: "contradiction",
        });
      }
    }
  }
  return entries;
}

/** Sum of an agent's ledger points, capped at LEDGER_CAP. */
export function ledgerDeductionTotal(entries: readonly LedgerEntry[]): number {
  return Math.min(entries.reduce((total, entry) => total + entry.points, 0), LEDGER_CAP);
}

/** opening minus the given entries' (capped) deduction total, clamped to the 0-100 scale. */
export function boundedScore(opening: number | null, entries: readonly LedgerEntry[]): number | null {
  if (opening === null) return null;
  return Math.max(0, Math.min(100, opening - ledgerDeductionTotal(entries)));
}

/**
 * Whether a resolution structurally satisfies its own type's requirement. This is the only
 * thing that earns a ledger entry its points back — a resolution of the right shape restores
 * them in full, anything else restores none.
 */
export function isResolutionStructurallyValid(resolution: LedgerResolution): boolean {
  if (resolution.type === "corrected_claim") {
    return typeof resolution.correctedClaim === "string" && resolution.correctedClaim.trim().length > 0;
  }
  if (resolution.type === "evidence_upgrade") {
    if (resolution.relabeledGrounding === "assumption" || resolution.relabeledGrounding === "unknown") {
      return true;
    }
    return typeof resolution.evidenceNote === "string" && resolution.evidenceNote.trim().length > 0;
  }
  if (resolution.type === "conceded_rescore") {
    return resolution.claimWithdrawn === true;
  }
  return false;
}

/** Matches each supplied resolution to the entry it names, one resolution per entry (first wins). */
export function matchResolutions(
  entries: readonly LedgerEntry[],
  resolutions: readonly LedgerResolution[],
): Map<string, { resolution: LedgerResolution; recovered: boolean }> {
  const matched = new Map<string, { resolution: LedgerResolution; recovered: boolean }>();
  const entryIds = new Set(entries.map((entry) => entry.id));
  for (const resolution of resolutions) {
    if (!entryIds.has(resolution.entryId) || matched.has(resolution.entryId)) continue;
    matched.set(resolution.entryId, { resolution, recovered: isResolutionStructurallyValid(resolution) });
  }
  return matched;
}

/** Human-readable ledger block for a specialist's rebuttal prompt; empty when it has no entries. */
export function ledgerAppendixFor(entries: readonly LedgerEntry[]): string {
  if (entries.length === 0) return "";
  const lines = [
    "RED TEAM DEDUCTION LEDGER",
    'Code, not you, priced these flaws from a fixed table. Resolve each by id in a top-level ledgerResolutions array: [{ entryId, type }]. type is "corrected_claim" (add correctedClaim, the corrected text), "evidence_upgrade" (add relabeledGrounding as "assumption" or "unknown", or add evidenceNote), or "conceded_rescore" (add claimWithdrawn: true). An entry you do not resolve stays an unrecovered deduction: your revised score may not exceed your opening score minus the unrecovered total.',
  ];
  for (const entry of entries) {
    lines.push(`- id: ${entry.id}; flawType: ${entry.flawType}; points: ${entry.points}; anchor: "${entry.anchor}"`);
  }
  return lines.join("\n");
}

function parseLedgerResolutions(value: unknown): LedgerResolution[] {
  if (!Array.isArray(value)) return [];
  const resolutions: LedgerResolution[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const entryId = typeof record.entryId === "string" ? record.entryId.trim() : "";
    const type = typeof record.type === "string" ? record.type.trim() : "";
    if (!entryId || !(RESOLUTION_TYPES as readonly string[]).includes(type)) continue;
    resolutions.push({
      entryId,
      type: type as ResolutionType,
      ...(typeof record.correctedClaim === "string" ? { correctedClaim: record.correctedClaim.trim() } : {}),
      ...(record.relabeledGrounding === "assumption" || record.relabeledGrounding === "unknown"
        ? { relabeledGrounding: record.relabeledGrounding }
        : {}),
      ...(typeof record.evidenceNote === "string" ? { evidenceNote: record.evidenceNote.trim() } : {}),
      ...(typeof record.claimWithdrawn === "boolean" ? { claimWithdrawn: record.claimWithdrawn } : {}),
    });
  }
  return resolutions;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items = value.map((item) => (typeof item === "string" ? item.trim() : ""));
  if (items.some((item) => !item)) return null;
  return items;
}

function parseClaims(value: unknown): Claim[] | null {
  if (!Array.isArray(value)) return null;
  const claims: Claim[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) return null;
    const statement = requiredString(record, "statement");
    const grounding = record.grounding;
    if (!statement || typeof grounding !== "string") return null;
    if (!(GROUNDINGS as readonly string[]).includes(grounding)) return null;
    const evidenceNote =
      typeof record.evidenceNote === "string" ? record.evidenceNote.trim() : "";
    if (grounding === "supported_evidence" && !evidenceNote) return null;
    if (
      (grounding === "assumption" || grounding === "unknown") &&
      /https?:\/\//i.test(statement)
    ) {
      return null;
    }
    claims.push({
      statement,
      grounding: grounding as Grounding,
      ...(evidenceNote ? { evidenceNote } : {}),
    });
  }
  return claims;
}

function parseFields(value: unknown): RoleFields | null {
  const record = asRecord(value);
  if (!record) return null;
  if ("citations" in record || "sources" in record) return null;
  const fields: RoleFields = {};
  for (const [key, field] of Object.entries(record)) {
    if (typeof field === "string" || typeof field === "number" || typeof field === "boolean") {
      fields[key] = field;
      continue;
    }
    if (Array.isArray(field) && field.every((item) => typeof item === "string")) {
      fields[key] = field.map((item) => item.trim()).filter(Boolean);
      continue;
    }
    return null;
  }
  return fields;
}

const VC_TEXT_FIELDS = [
  ["strongestInvestmentCase", "strongest_investment_case"],
  ["biggestFundabilityRisk", "biggest_fundability_risk"],
  ["marketSizeConcern", "market_size_concern"],
  ["first100Users", "first_100_users"],
  ["defensibilityConcern", "defensibility_concern"],
  ["killShotQuestion", "kill_shot_question"],
  ["oneLineVerdict", "one_line_verdict"],
] as const;

function parseVc(fields: RoleFields, positionLabel: string): VcScorecard | ParseResult {
  const score = fields.score;
  const investmentPosition = fields.investmentPosition;
  if (typeof score !== "number") {
    return invalid(`score must be a number; received ${shown(score)}.`, "vc.score.not_number");
  }
  if (!Number.isInteger(score)) {
    return invalid(`score must be an integer from 0 to 100; received ${shown(score)}.`, "vc.score.not_integer");
  }
  if (score < 0 || score > 100) {
    return invalid(`score must be an integer from 0 to 100; received ${shown(score)}.`, "vc.score.out_of_range");
  }
  if (typeof investmentPosition !== "string") {
    return invalid(
      `investmentPosition must be a string; received ${shown(investmentPosition)}.`,
      "vc.investment_position.not_string",
    );
  }
  if (!isVcPosition(investmentPosition)) {
    return invalid(
      `investmentPosition must be INVEST, MAYBE, or PASS; received ${shown(investmentPosition)}.`,
      "vc.investment_position.invalid",
    );
  }
  if (positionLabel !== investmentPosition) {
    return invalid(
      `investmentPosition must match positionLabel; investmentPosition is ${shown(investmentPosition)} and positionLabel is ${shown(positionLabel)}.`,
      "vc.position_label.mismatch",
    );
  }
  const text: Record<(typeof VC_TEXT_FIELDS)[number][0], string> = {
    strongestInvestmentCase: "",
    biggestFundabilityRisk: "",
    marketSizeConcern: "",
    first100Users: "",
    defensibilityConcern: "",
    killShotQuestion: "",
    oneLineVerdict: "",
  };
  for (const [field, code] of VC_TEXT_FIELDS) {
    const value = fields[field];
    if (typeof value !== "string") {
      return invalid(`${field} must be a string; received ${shown(value)}.`, `vc.${code}.not_string`);
    }
    text[field] = value;
  }
  for (const [field, code] of VC_TEXT_FIELDS) {
    if (!text[field].trim()) {
      return invalid(`${field} is blank; received ${shown(text[field])}.`, `vc.${code}.blank`);
    }
  }
  return {
    score,
    investmentPosition,
    strongestInvestmentCase: text.strongestInvestmentCase.trim(),
    biggestFundabilityRisk: text.biggestFundabilityRisk.trim(),
    marketSizeConcern: text.marketSizeConcern.trim(),
    first100Users: text.first100Users.trim(),
    defensibilityConcern: text.defensibilityConcern.trim(),
    killShotQuestion: text.killShotQuestion.trim(),
    oneLineVerdict: text.oneLineVerdict.trim(),
  };
}

const COMPETITOR_TEXT_FIELDS = [
  ["incumbent", "incumbent"],
  ["crushPlan", "crush_plan"],
  ["weakMoat", "weak_moat"],
  ["copyabilityRisk", "copyability_risk"],
  ["distributionDisadvantage", "distribution_disadvantage"],
  ["dangerousMove", "dangerous_move"],
  ["founderQuestion", "founder_question"],
  ["verdict", "verdict"],
] as const;

function parseCompetitor(fields: RoleFields, positionLabel: string): CompetitorScorecard | ParseResult {
  const threatScore = fields.threatScore;
  const stance = fields.stance;
  if (typeof threatScore !== "number") {
    return invalid(
      `threatScore must be a number; received ${shown(threatScore)}.`,
      "competitor.threat_score.not_number",
    );
  }
  if (!Number.isInteger(threatScore)) {
    return invalid(
      `threatScore must be an integer from 0 to 100; received ${shown(threatScore)}.`,
      "competitor.threat_score.not_integer",
    );
  }
  if (threatScore < 0 || threatScore > 100) {
    return invalid(
      `threatScore must be an integer from 0 to 100; received ${shown(threatScore)}.`,
      "competitor.threat_score.out_of_range",
    );
  }
  if (typeof stance !== "string") {
    return invalid(`stance must be a string; received ${shown(stance)}.`, "competitor.stance.not_string");
  }
  if (!isCompetitorStance(stance)) {
    return invalid(
      `stance must be NOT_A_THREAT, COPYABLE_FEATURE, or REAL_WEDGE; received ${shown(stance)}.`,
      "competitor.stance.invalid",
    );
  }
  if (positionLabel !== stance) {
    return invalid(
      `stance must match positionLabel; stance is ${shown(stance)} and positionLabel is ${shown(positionLabel)}.`,
      "competitor.stance.mismatch",
    );
  }
  const text: Record<(typeof COMPETITOR_TEXT_FIELDS)[number][0], string> = {
    incumbent: "",
    crushPlan: "",
    weakMoat: "",
    copyabilityRisk: "",
    distributionDisadvantage: "",
    dangerousMove: "",
    founderQuestion: "",
    verdict: "",
  };
  for (const [field, code] of COMPETITOR_TEXT_FIELDS) {
    const value = fields[field];
    if (typeof value !== "string" || !value.trim()) {
      return invalid(
        `${field} is missing or blank; received ${shown(value)}.`,
        `competitor.${code}.missing`,
      );
    }
    text[field] = value.trim();
  }
  return {
    threatScore,
    stance,
    incumbent: text.incumbent,
    crushPlan: text.crushPlan,
    weakMoat: text.weakMoat,
    copyabilityRisk: text.copyabilityRisk,
    distributionDisadvantage: text.distributionDisadvantage,
    dangerousMove: text.dangerousMove,
    founderQuestion: text.founderQuestion,
    verdict: text.verdict,
  };
}

function parseDecision(record: Record<string, unknown>): ChairDecision | null {
  const verdict = record.verdict;
  if (typeof verdict !== "string" || !isChairVerdict(verdict)) return null;
  const decisiveReasons = stringList(record.decisiveReasons);
  const disagreements = stringList(record.disagreements);
  const unresolvedRisks = stringList(record.unresolvedRisks);
  const nextSteps = stringList(record.nextSteps);
  if (!decisiveReasons || !disagreements || !unresolvedRisks || !nextSteps) return null;
  const pivotDirection =
    typeof record.pivotDirection === "string" ? record.pivotDirection.trim() : "";
  if (verdict === "pivot" && !pivotDirection) return null;
  if (verdict !== "pivot" && pivotDirection) return null;
  return {
    verdict,
    decisiveReasons,
    disagreements,
    unresolvedRisks,
    nextSteps,
    ...(verdict === "pivot" ? { pivotDirection } : {}),
  };
}

export function parseModelJson(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(trimmed);
}

export function parseContribution(
  role: RoleId,
  stage: ContributionStage,
  raw: string,
  opening?: OpeningComparison | null,
): ParseResult {
  let parsed: unknown;
  try {
    parsed = parseModelJson(raw);
  } catch {
    return invalid("The model response was not valid JSON.");
  }
  const record = asRecord(parsed);
  if (!record) return invalid("The model response must be a JSON object.");
  if ("citations" in record || "sources" in record) {
    return invalid("Generated citations are not accepted in this release.");
  }
  const summary = requiredString(record, "summary");
  const rationale = requiredString(record, "rationale");
  const positionLabel = requiredString(record, "positionLabel");
  const assumptions = parseClaims(record.assumptions);
  const risks = stringList(record.risks);
  const fields = parseFields(record.fields ?? {});
  if (!summary || !rationale || !positionLabel || !assumptions || !risks || !fields) {
    return invalid("The response is missing required envelope fields.");
  }
  if ((role === "customer" || role === "engineer") &&
      (stage === "assessment" || stage === "rebuttal")) {
    const { field, max } = SPECIALIST_SCORE_SPECS[role];
    if (field in fields && getPrimaryScore({ role, stage, fields }) === null) {
      return invalid(`${field} must be an integer from 0 to ${max} when supplied.`);
    }
  }
  if (isChairVerdict(positionLabel) && role !== "chair") {
    return invalid("Only the Chair may use an Invest, Pivot, or Pass verdict label.");
  }
  if (role !== "chair" && positionLabel.toLowerCase() === "pivot") {
    return invalid("Pivot is a Chair verdict, not a specialist position.");
  }

  let changed: boolean | null = null;
  let changeReason: string | null = null;
  if (stage === "rebuttal") {
    changed = readChangedFlag(record, fields);
    let derived = false;
    if (changed == null) {
      changed = deriveChangedFlag(opening, positionLabel, getPrimaryScore({ role, stage, fields }));
      derived = changed != null;
    }
    if (changed == null) {
      return invalid("A rebuttal must state whether the recommendation changed.");
    }
    changeReason = readChangeReason(record, fields);
    if (!changeReason && !(derived && !changed)) {
      return invalid("A rebuttal must explain why the recommendation changed or held.");
    }
  }

  let decision: ChairDecision | null = null;
  let vc: VcScorecard | null = null;
  let competitor: CompetitorScorecard | null = null;
  if (stage === "verdict_chat") {
    if (role !== "chair" || positionLabel !== "discussion" || record.decision != null) {
      return invalid("Verdict chat is a Chair discussion and cannot return a new decision.");
    }
  } else if (role === "chair") {
    if (stage !== "verdict") return invalid("The Chair only speaks at the verdict.");
    const decisionRecord = asRecord(record.decision);
    if (!decisionRecord) return invalid("The Chair response is missing a decision.");
    decision = parseDecision(decisionRecord);
    if (!decision) return invalid("The Chair decision is incomplete.");
    if (positionLabel.toLowerCase() !== decision.verdict) {
      return invalid("The Chair position label must match the verdict.");
    }
  } else if (record.decision != null) {
    return invalid("Only the Chair may return a final verdict.");
  }

  if (role === "vc" && (stage === "assessment" || stage === "rebuttal")) {
    const parsedVc = parseVc(fields, positionLabel);
    if ("ok" in parsedVc) return parsedVc;
    vc = parsedVc;
  }

  if (role === "competitor" && (stage === "assessment" || stage === "rebuttal")) {
    const parsedCompetitor = parseCompetitor(fields, positionLabel);
    if ("ok" in parsedCompetitor) return parsedCompetitor;
    competitor = parsedCompetitor;
  }

  if (role === "red_team" && stage === "challenge") {
    const targeted = fields.targetedRoles;
    const questions = fields.questions;
    const partial = fields.reviewComplete === false;
    if (!Array.isArray(questions) || questions.length === 0) {
      return invalid("Red Team must ask targeted questions.");
    }
    const noSupportableChallenges = Array.isArray(fields.challengeStatus) &&
      fields.challengeStatus.length > 0 && fields.challengeStatus.every((status) => status === "unavailable");
    if (!Array.isArray(targeted) || (targeted.length === 0 && !partial && !noSupportableChallenges)) {
      return invalid("Red Team must name the roles it is challenging.");
    }
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      role,
      stage,
      summary,
      rationale,
      assumptions,
      risks,
      positionLabel,
      changed,
      changeReason,
      fields,
      decision,
      vc,
      competitor,
      ledgerResolutions: parseLedgerResolutions(record.ledgerResolutions),
    },
  };
}
