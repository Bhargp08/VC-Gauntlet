import type { IncomingMessage, ServerResponse } from "node:http";
import { validateBrief } from "./brief";
import { SPECIALIST_ROLES, createRoleRegistry, type RoleId } from "./contract";
import { addFounderInput, attachRejectionDebug, beginTurn, completeTurn, createRun, failTurn, publicDebateRun, requestVerdict, retryTurn, type DebateResult, type DebateRun, type DebateFailure, type RejectionDiagnostic } from "./debate";
import { generateContribution, providerStatus, readProviderConfig, createOpenAiClient, withRepairPrompt, type ModelClient } from "./provider";
import { generateRedTeamReview, redTeamRequestFromRun } from "./redTeam";
import { ROLE_INSTRUCTIONS } from "./roles";
import { registerVcAgent, runVcTurn } from "./vc";
import { registerCompetitorAgent, runCompetitorTurn } from "./competitor";
import { registerChair, runChairTurn } from "./chair";
import { chairChatContextGap, runChairChatTurn, type ChairChatExchange } from "./verdictChat";

const runs = new Map<string, DebateRun>();
const chairChats = new Map<string, ChairChatExchange[]>();
const activeChairChats = new Set<string>();
const registry = createRoleRegistry(ROLE_INSTRUCTIONS);
registerVcAgent(registry);
registerCompetitorAgent(registry);
registerChair(registry);

export function storeRun(run: DebateRun) { runs.set(run.id, run); }
export function inspectRun(id: string): DebateRun | undefined { return runs.get(id); }

function send(res: ServerResponse, status: number, payload: unknown): true {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(redactPayload(payload)));
  return true;
}

function redactPayload(payload: unknown): unknown {
  if (!record(payload) || !record(payload.run)) return payload;
  return { ...payload, run: publicDebateRun(payload.run as unknown as DebateRun) };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const part of req) {
    text += part;
    if (Buffer.byteLength(text) > 1_048_576) throw new Error("Request too large");
  }
  const value: unknown = text ? JSON.parse(text) : {};
  if (!record(value)) throw new Error("Invalid object");
  return value;
}

function nextRole(run: DebateRun): RoleId | null {
  if (run.phase === "assessments" || run.phase === "rebuttals") {
    const stage = run.phase === "assessments" ? "assessment" : "rebuttal";
    return SPECIALIST_ROLES.find((role) => !run.messages.some((m) => m.speaker === role && m.stage === stage)) ?? null;
  }
  if (run.phase === "challenge") return "red_team";
  if (run.phase === "verdict") return "chair";
  return null;
}

async function generateTurn(current: DebateRun, locked: DebateRun, role: RoleId, client: ModelClient): Promise<DebateResult> {
  // Adapters own their validation and turn completion. The API publishes the lock
  // before awaiting them, while giving each adapter the unlocked input snapshot.
  if (role === "vc") return runVcTurn(current, client, registry);
  if (role === "competitor") return runCompetitorTurn(current, client, registry);
  if (role === "chair") return runChairTurn(current, client, registry);
  const stage = locked.lock!.stage;
  const generated = role === "red_team"
    ? await generateRedTeamReview(redTeamRequestFromRun(locked), client, registry)
    : await generateContribution(locked, role, stage, registry, client);
  if (!generated.ok) {
    return { ok: false, error: generated.error, value: failTurn(locked, generated.error) };
  }
  return completeTurn(locked, generated.raw);
}

function watchingClient(client: ModelClient, sink: { raw?: string }): ModelClient {
  return {
    async complete(input) {
      const raw = await client.complete(input);
      sink.raw = raw;
      return raw;
    },
  };
}

async function generateOnce(
  current: DebateRun,
  locked: DebateRun,
  role: RoleId,
  client: ModelClient,
  rejections: RejectionDiagnostic[],
): Promise<DebateResult> {
  const sink: { raw?: string } = {};
  const result = await generateTurn(current, locked, role, watchingClient(client, sink));
  if (!result.ok && result.error.code === "invalid_response") {
    rejections.push({
      role,
      stage: locked.lock?.stage ?? null,
      reason: result.error.message,
      raw: sink.raw ?? "",
    });
  }
  return result;
}

function withValidationFeedback(provider: ModelClient, role: RoleId, failure?: DebateFailure): ModelClient {
  if (failure?.code !== "invalid_response") return provider;
  const reminders = [
    "summary, rationale and positionLabel must be top-level strings; fields is a flat object.",
    "Return the full required envelope, not only the corrected field.",
  ];
  if (role === "vc" || role === "competitor" || role === "customer" || role === "engineer") {
    reminders.push("At stage rebuttal include top-level changed (a JSON boolean true or false, never the strings \"true\"/\"false\" and never only inside fields), top-level changeReason (a nonempty string), and the full scorecard in fields; neither summary nor a prose claim substitutes for these keys.");
    reminders.push("At stage rebuttal answer the Red Team question addressed to your role in fields.challengeAnswer, a nonempty string.");
  }
  if (role === "vc" || role === "competitor") {
    reminders.push("Rebuttal quotes belong in fields.challengeReference, never a top-level challengeReference.");
  }
  if (role === "customer" || role === "engineer") {
    reminders.push("changed must match the scorecard: false only when the opening score and positionLabel are both unchanged; true only when score or positionLabel differs from the opening.");
  }
  if (role === "competitor") {
    reminders.push("If naming an incumbent absent from the brief, repeat its exact name in an assumption or unknown claim.");
  }
  if (role === "chair") {
    reminders.push('For an unchanged conclusion, set fields.whatChanged to "The debate did not change the conclusion." and fields.changeSource to "none". KILL requires fields.fatalObjection (a nonempty string naming the objection) and fields.doNotBuild true. Include fields.testParticipant, testAction, testObservable, testSuccess, testFailure and integer testDays from 1 to 7. For KILL fields.finalNote must explicitly say Do not build. decision.decisiveReasons, decision.disagreements, decision.unresolvedRisks and decision.nextSteps are nonempty string arrays. Include the exact fields.biggestUnresolvedRisk text (or a clear super/substring of it) inside decision.unresolvedRisks. decision.disagreements must name at least two of VC, Customer, Competitor and Engineer from the supplied record (role labels or ids are fine), explaining their disagreement or convergence without inventing one. Nest the whole response as top-level summary, rationale, positionLabel, assumptions, risks, fields, and decision keys, never inside an extra wrapper key. Only set fields.concessionsCited, naming a role whose own rebuttal recorded changed:true, if fields.whatChanged attributes a concession to that specialist by name; do not add it for ordinary use of the word "conceded".');
    reminders.push("fields.challengeReviewStatus and fields.challengeReviewNote are arrays of four strings in order vc, customer, competitor, engineer; each status is answered, weak, or unanswered. A challenge whose rebuttal gave no challengeAnswer is unanswered. Each weak or unanswered challenge must name that specialist in its dimension reason: VC in fundabilityReason, Customer in demandReason, Competitor in defensibilityReason, Engineer in buildabilityReason.");
  }
  return {
    complete: (input) => provider.complete({ ...input,
      user: `${input.user}\n\nRETRY VALIDATION FEEDBACK: The previous response was rejected: ${failure.message} Correct the requested JSON format and quoted source references without inventing claims or changing supplied evidence. ${reminders.join(" ")}`,
    }),
  };
}

async function executeTurn(run: DebateRun, role: RoleId, res: ServerResponse, previousFailure?: DebateFailure): Promise<true> {
  const started = beginTurn(run, role);
  if (!started.ok) return send(res, 409, { error: started.error.message, run: started.value });
  storeRun(started.value);
  const config = readProviderConfig();
  if (!config.ok) {
    const failed = failTurn(started.value, config.error);
    storeRun(failed);
    return send(res, 503, { error: config.error.message, run: failed });
  }
  const client = withValidationFeedback(createOpenAiClient(config.value), role, previousFailure);
  const rejections: RejectionDiagnostic[] = [];
  let result: DebateResult;
  try {
    result = await generateOnce(run, started.value, role, client, rejections);
    if (!result.ok && result.error.code === "invalid_response") {
      const rejected = rejections[0];
      const repairing = withRepairPrompt(client, { reason: rejected.reason, raw: rejected.raw });
      result = await generateOnce(run, started.value, role, repairing, rejections);
    }
  } catch {
    const error = { code: "provider_failure" as const, message: "Generation failed. Retry this contribution.", phase: started.value.phase, role };
    result = { ok: false, error, value: failTurn(started.value, error) };
  }
  if (!result.ok && rejections.length > 0) {
    result = { ok: false, error: result.error, value: attachRejectionDebug(result.value, rejections) };
  }
  storeRun(result.value);
  return send(res, result.ok ? 200 : result.error.code === "incomplete_context" ? 409 : 502, result.ok ? { run: result.value } : { error: result.error.message, run: result.value });
}

export async function handleDebateApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const path = req.url?.split("?")[0];
  if (!path?.startsWith("/api/debate/")) return false;
  if (!["start", "advance", "founder", "verdict", "verdict-chat"].some((route) => path === `/api/debate/${route}`)) {
    return send(res, 404, { error: "Debate endpoint not found." });
  }
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    return send(res, 405, { error: "Debate requests require POST." });
  }
  let input: Record<string, unknown>;
  try { input = await body(req); }
  catch { return send(res, 400, { error: "Enter a valid debate request." }); }
  if (path === "/api/debate/start") {
    const brief = validateBrief(record(input.brief) ? input.brief : {});
    if (!brief.ok) return send(res, 400, { error: "Complete the required idea details.", fields: brief.errors });
    const run = createRun(brief.value);
    storeRun(run);
    return send(res, 200, { run });
  }
  if (typeof input.runId !== "string" || !input.runId.trim()) return send(res, 400, { error: "A debate run ID is required." });
  const run = runs.get(input.runId);
  if (!run) return send(res, 404, { error: "Debate run not found." });

  if (path === "/api/debate/verdict-chat") {
    const gap = chairChatContextGap(run);
    if (gap) return send(res, 409, { error: gap });
    if (typeof input.question !== "string" || !input.question.trim() ||
        (input.newEvidence !== undefined && typeof input.newEvidence !== "string")) {
      return send(res, 400, { error: "Enter a question and optional new evidence for the Chair." });
    }
    if (activeChairChats.has(run.id)) return send(res, 409, { error: "Wait for the Chair's current answer." });
    const config = readProviderConfig();
    if (!config.ok) return send(res, 503, { error: config.error.message });
    const chatInput = { question: input.question.trim(), newEvidence: (input.newEvidence as string | undefined)?.trim() };
    activeChairChats.add(run.id);
    try {
      const history = chairChats.get(run.id) ?? [];
      const result = await runChairChatTurn(run, chatInput, createOpenAiClient(config.value), history);
      if (!result.ok) return send(res, 502, { error: result.error.message });
      chairChats.set(run.id, [...history, { input: chatInput, reply: result.reply }]);
      return send(res, 200, { reply: result.reply });
    } finally { activeChairChats.delete(run.id); }
  }

  if (path === "/api/debate/founder") {
    if (typeof input.founderMessage !== "string" || !input.founderMessage.trim()) {
      return send(res, 400, { error: "Enter a founder question or evidence.", run });
    }
    const added = addFounderInput(run, input.founderMessage);
    if (!added.ok) return send(res, 409, { error: added.error.message, run });
    return executeTurn(added.value, "customer", res);
  }

  let current = run;
  if (path === "/api/debate/verdict" && current.phase !== "verdict") {
    const requested = requestVerdict(current);
    if (!requested.ok) return send(res, 409, { error: requested.error.message, run: current });
    current = requested.value;
  }
  // Preserve the failed role before retryTurn clears the failure. In the founder
  // phase there is no ordinary nextRole, so the recorded failure identifies it.
  const previousFailure = current.failure ?? undefined;
  const role = current.failure?.role ?? nextRole(current);
  if (current.failure) {
    const retried = retryTurn(current);
    if (!retried.ok) return send(res, 409, { error: retried.error.message, run: current });
    current = retried.value;
  }
  if (!role) return send(res, 409, { error: "Ask a founder question or request the verdict.", run: current });
  return executeTurn(current, role, res, previousFailure);
}

/** Shared dev/production API boundary. */
export async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.url?.split("?")[0] === "/api/provider-status") {
    if (req.method !== "GET") return send(res, 405, { error: "Provider status requires GET." });
    return send(res, 200, providerStatus());
  }
  return handleDebateApi(req, res);
}
