import {
  createRoleRegistry,
  isSpecialist,
  type ContractError,
  type ContributionStage,
  type RoleId,
  type RoleRegistry,
} from "./contract";
import { contextSnapshot, renderContext, type DebateRun } from "./debate";

export interface ProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export type ProviderStatus =
  | { configured: true; model: string; message: string }
  | { configured: false; model: string; message: string };

export interface ModelClient {
  complete(input: {
    system: string;
    user: string;
    signal?: AbortSignal;
  }): Promise<string>;
}

const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const MAX_PROVIDER_ERROR_MESSAGE_LENGTH = 500;

function providerErrorMessage(payload: unknown, apiKey: string): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const nested = record.error;
  const message = typeof record.message === "string"
    ? record.message
    : nested && typeof nested === "object" && !Array.isArray(nested) && typeof (nested as Record<string, unknown>).message === "string"
      ? (nested as Record<string, unknown>).message as string
      : null;
  if (!message) return null;
  return (apiKey ? message.split(apiKey).join("[redacted]") : message)
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/AIza[\w-]+/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PROVIDER_ERROR_MESSAGE_LENGTH) || null;
}

async function providerHttpError(response: Response, apiKey: string): Promise<string> {
  let message: string | null = null;
  try {
    message = providerErrorMessage(JSON.parse(await response.text()), apiKey);
  } catch {
    // Deliberately do not expose arbitrary non-JSON response bodies.
  }
  return message
    ? `The AI provider returned HTTP ${response.status}: ${message}`
    : `The AI provider returned HTTP ${response.status}.`;
}

export function providerStatus(env: Record<string, string | undefined> = process.env): ProviderStatus {
  const model = env.GAUNTLET_MODEL?.trim() || DEFAULT_MODEL;
  if (!env.OPENAI_API_KEY?.trim()) {
    return {
      configured: false,
      model,
      message:
        "AI provider is not configured. Set OPENAI_API_KEY on the server. Sample debates are not used.",
    };
  }
  return {
    configured: true,
    model,
    message: "Provider configured. Responses come from the model, not a scripted debate.",
  };
}

export function readProviderConfig(
  env: Record<string, string | undefined> = process.env,
): { ok: true; value: ProviderConfig } | { ok: false; error: ContractError } {
  const status = providerStatus(env);
  if (!status.configured) {
    return {
      ok: false,
      error: { code: "missing_credentials", message: status.message },
    };
  }
  return {
    ok: true,
    value: {
      apiKey: env.OPENAI_API_KEY!.trim(),
      baseUrl: (env.OPENAI_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/$/, ""),
      model: status.model,
    },
  };
}

export function createOpenAiClient(
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 45_000,
): ModelClient {
  return {
    async complete({ system, user, signal }) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: config.model,
            temperature: 0.4,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
          signal: combined,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw Object.assign(new Error("The AI provider timed out."), { code: "timeout" });
        }
        throw Object.assign(new Error("The AI provider request failed."), {
          code: "provider_failure",
        });
      }
      if (!response.ok) {
        throw Object.assign(new Error(await providerHttpError(response, config.apiKey)), {
          code: "provider_failure",
        });
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content;
      if (!content || !content.trim()) {
        throw Object.assign(new Error("The AI provider returned an empty response."), {
          code: "invalid_response",
        });
      }
      return content;
    },
  };
}

const ENVELOPE_INSTRUCTIONS = `Return one JSON object and nothing else.
Required keys: summary, rationale, assumptions, risks, positionLabel, fields. summary, rationale and positionLabel are strings (never objects). fields is a flat object of strings, numbers, booleans or string arrays. Omit absent optional values rather than returning null.
assumptions is an array of { statement, grounding, evidenceNote? }.
grounding is founder_provided, supported_evidence, assumption, or unknown.
supported_evidence requires evidenceNote. Do not invent citations, URLs, or sources.
risks is a non-empty array of strings.
Do not include citations or sources keys.
Label unsupported market, demand, and competitor claims as assumption or unknown.
VC assessments and rebuttals must set positionLabel to INVEST, MAYBE, or PASS and fields.score to an integer from 0 to 100, with fields.investmentPosition matching positionLabel, plus strongestInvestmentCase, biggestFundabilityRisk, marketSizeConcern, first100Users, defensibilityConcern, killShotQuestion, and oneLineVerdict. first100Users is the distribution question. MAYBE is not Pivot. A founder reply answers the question and does not change the investment position.
Competitor assessments and rebuttals must set positionLabel and fields.stance to NOT_A_THREAT, COPYABLE_FEATURE, or REAL_WEDGE, and fields.threatScore to an integer from 0 to 100, plus incumbent, crushPlan, weakMoat, copyabilityRisk, distributionDisadvantage, dangerousMove, founderQuestion, and verdict. That stance is not a Chair verdict.
Customer assessments and rebuttals must include fields.adoptionScore, an integer from 0 to 100 measuring the likelihood the target customer adopts AND pays, alongside the existing positionLabel and supporting fields.
Engineer assessments and rebuttals must include fields.feasibilityScore, an integer from 0 to 100 measuring buildability, alongside the existing positionLabel and supporting fields.
For Customer and Engineer rebuttals, return the revised score and justify it in rationale and changeReason. When changed is false, retain the opening score. These scores are not Chair verdicts.
Red Team challenges follow the Red Team field instructions exactly; code derives fields.targetedRoles and fields.questions.
Rebuttals must set top-level changed to the JSON boolean true or false (never the strings "true"/"false", never nested only under fields) and top-level changeReason to a nonempty string. VC and Competitor rebuttals must include fields.challengeReference as a string quoting a phrase verbatim from the Red Team summary or rationale. Every specialist rebuttal answers the question the Red Team addressed to its role in fields.challengeAnswer, a nonempty string; the Chair treats a missing answer as an unanswered challenge.
Only the Chair in stage verdict returns decision: { verdict, decisiveReasons, disagreements, unresolvedRisks, nextSteps, pivotDirection? } with verdict invest, pivot, or pass. Pivot requires pivotDirection. The Chair verdict positionLabel must match that verdict. In verdict_chat, return positionLabel discussion and no decision.`;

const ASSESSMENT_REPORT_INSTRUCTIONS = `Keep the assessment report inside the existing role envelope. Do not add a report key, fields.report, or a separate top-level output structure.
Use rationale as a string containing 2-4 short points, separated by newlines and prefixed with "- ". Explain why the score and position follow from the brief; keep each point to one concrete sentence, like the concise scorecard fields.
Put the single biggest risk first in the existing risks array; keep any remaining risks concise. For the VC, that first risk must agree with fields.biggestFundabilityRisk.
Use the existing assumptions array for labeled claims, with the existing grounding values and evidenceNote rule. Distinguish founder-provided statements from verified evidence, assumptions, and unknowns; never invent facts to fill the card.
Keep summary and all existing role-specific fields. No per-agent report format.`;

function envelopeInstructions(role: RoleId): string {
  const prefixes: Array<[string, RoleId[]]> = [
    ["VC assessments", ["vc"]], ["Competitor assessments", ["competitor"]],
    ["Customer assessments", ["customer"]], ["Engineer assessments", ["engineer"]],
    ["For Customer and Engineer", ["customer", "engineer"]],
    ["Red Team challenges", ["red_team"]], ["Only the Chair", ["chair"]],
  ];
  return ENVELOPE_INSTRUCTIONS.split("\n").filter((line) => {
    const specific = prefixes.find(([prefix]) => line.startsWith(prefix));
    return !specific || specific[1].includes(role);
  }).join("\n");
}

export function buildGenerationPrompt(
  run: DebateRun,
  role: RoleId,
  stage: ContributionStage,
  registry: RoleRegistry,
  appendix = "",
): { ok: true; system: string; user: string } | { ok: false; error: ContractError } {
  const instructions = registry.instructions(role);
  if (!instructions) {
    return {
      ok: false,
      error: {
        code: "role_not_configured",
        message: `${role} has no instructions registered. This foundation session does not invent a debate.`,
      },
    };
  }
  const snapshot = contextSnapshot(run);
  if (isSpecialist(role) && stage === "assessment") snapshot.messages = [];
  const context = renderContext(snapshot);
  return {
    ok: true,
    system: `${instructions}\n\n${envelopeInstructions(role)}${isSpecialist(role) && stage === "assessment" ? `\n\n${ASSESSMENT_REPORT_INSTRUCTIONS}` : ""}`,
    user: `Role: ${role}\nStage: ${stage}\n\n${context}${appendix.trim() ? `\n\n${appendix.trim()}` : ""}\n\nRespond only to this brief and the discussion so far.`,
  };
}

export function repairAppendix(reason: string, raw: string): string {
  return [
    "REPAIR REQUEST",
    "Your previous response was rejected by validation.",
    `Failure reason: ${reason}`,
    "Previous raw output:",
    raw,
    "Fix ONLY the invalid items named by the failure reason.",
    "Preserve your analysis and scores where they are already valid.",
    "Do not add a second contribution. Return one corrected JSON object and nothing else.",
  ].join("\n");
}

export function withRepairPrompt(
  client: ModelClient,
  repair: { reason: string; raw: string },
): ModelClient {
  return {
    complete(input) {
      return client.complete({
        ...input,
        user: `${input.user}\n\n${repairAppendix(repair.reason, repair.raw)}`,
      });
    },
  };
}

export async function generateContribution(
  run: DebateRun,
  role: RoleId,
  stage: ContributionStage,
  registry: RoleRegistry,
  client: ModelClient | null,
  appendix = "",
): Promise<{ ok: true; raw: string } | { ok: false; error: ContractError }> {
  const prompt = buildGenerationPrompt(run, role, stage, registry, appendix);
  if (!prompt.ok) return prompt;
  if (!client) {
    const status = providerStatus();
    return {
      ok: false,
      error: {
        code: "missing_credentials",
        message: status.configured
          ? "No model client was provided."
          : status.message,
      },
    };
  }
  try {
    const raw = await client.complete({ system: prompt.system, user: prompt.user });
    return { ok: true, raw };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: string }).code)
        : "provider_failure";
    const safe =
      code === "timeout" || code === "invalid_response" || code === "provider_failure"
        ? code
        : "provider_failure";
    return {
      ok: false,
      error: {
        code: safe,
        message:
          error instanceof Error && error.message
            ? error.message
            : "The AI provider request failed.",
      },
    };
  }
}

export const sharedRegistry = createRoleRegistry();
