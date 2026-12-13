import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { handleDebateApi, storeRun } from "./server";
import { validateBrief, type IdeaBrief } from "./brief";
import {
  SPECIALIST_ROLES,
  chairVerdictFromVcPosition,
  createRoleRegistry,
  parseContribution,
  type RoleId,
} from "./contract";
import {
  addFounderInput,
  beginTurn,
  completeTurn,
  createRun,
  requestVerdict,
  type DebateRun,
} from "./debate";
import type { ModelClient } from "./provider";
import {
  CHAIR_INSTRUCTIONS,
  chairContextGap,
  chairVerdictFromScores,
  displayVerdictFor,
  normalizeChairPayload,
  parseFormattedChair,
  registerChair,
  runChairTurn,
  sharedVerdictFor,
} from "./chair";

function brief(extra: Partial<IdeaBrief> = {}): IdeaBrief {
  const result = validateBrief({
    idea: "Clinic intake copilot",
    problem: "Front desks lose booked visits to phone tag.",
    targetCustomer: "Independent clinic managers",
    solution: "An assistant that books from inbound calls.",
    businessModel: "Per-location monthly subscription",
    ...extra,
  });
  if (!result.ok) throw new Error("fixture");
  return result.value;
}

function client(reply: string | Error): ModelClient & { calls: number; last: string } {
  const state = { calls: 0, last: "" };
  return Object.assign(state, {
    async complete({ system, user }: { system: string; user: string }) {
      state.calls += 1;
      state.last = `${system}\n${user}`;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
}

function specialist(role: RoleId, position: string, stage: "assessment" | "rebuttal", changed = false) {
  const vcFields = {
    score: position === "PASS" ? 22 : 58,
    investmentPosition: position,
    strongestInvestmentCase: "Missed calls leak collected revenue.",
    biggestFundabilityRisk: "Scheduling incumbents can bundle a receptionist.",
    marketSizeConcern: "The clinic segment may not support venture scale.",
    first100Users: "Sell through the founder's clinic network.",
    defensibilityConcern: "Scheduling incumbents can copy call booking.",
    killShotQuestion: "Who renews after the pilot?",
    oneLineVerdict: "Real leak, unproven company.",
  };
  const competitorFields = {
    threatScore: 2,
    stance: "COPYABLE_FEATURE",
    incumbent: "Scheduling incumbents",
    crushPlan: "Bundle the booking feature and make it free.",
    weakMoat: "No proprietary clinic data.",
    copyabilityRisk: "A vendor can recreate the feature in a sprint.",
    distributionDisadvantage: "The incumbent already owns the clinic relationship.",
    dangerousMove: "Exclusive clinic data the incumbent cannot see.",
    founderQuestion: "What do you own if the incumbent bundles this?",
    verdict: "This is a feature, not a company.",
  };
  return JSON.stringify({
    summary: `${role} says ${position} about switching cost.`,
    rationale: `${role} argued from the brief, not from a market study.`,
    assumptions: [{ statement: `${role} demand beyond the brief is unproven.`, grounding: "assumption" }],
    risks: [`${role} channel may not repeat.`],
    positionLabel: role === "competitor" ? "COPYABLE_FEATURE" : position,
    fields: {
      ...(role === "vc" ? vcFields : role === "competitor" ? competitorFields : role === "red_team"
        ? { targetedRoles: [...SPECIALIST_ROLES], questions: ["Which switching claim is evidenced?"] }
        : {}),
      ...(stage === "rebuttal" ? { challengeAnswer: `${role} answers from the brief's switching evidence.` } : {}),
    },
    changed: stage === "rebuttal" ? changed : undefined,
    changeReason: stage === "rebuttal" ? "The challenge did not add new evidence." : undefined,
  });
}

function fill(run: DebateRun, role: RoleId, raw: string): DebateRun {
  const started = beginTurn(run, role);
  if (!started.ok) throw new Error(started.error.message);
  const done = completeTurn(started.value, raw);
  if (!done.ok) throw new Error(done.error.message);
  return done.value;
}

function ready(options: { founder?: string; customer?: string; engineer?: string; vcChanged?: boolean } = {}): DebateRun {
  let run = createRun(brief());
  run = fill(run, "vc", specialist("vc", "MAYBE", "assessment"));
  run = fill(run, "customer", specialist("customer", options.customer ?? "skeptical", "assessment"));
  run = fill(run, "competitor", specialist("competitor", "crowded", "assessment"));
  run = fill(run, "engineer", specialist("engineer", options.engineer ?? "buildable", "assessment"));
  const challenge = JSON.stringify({
    summary: "Pilot clinics rarely convert.",
    rationale: "A pilot is not willingness to pay.",
    assumptions: [{ statement: "Conversion is unknown.", grounding: "unknown" }],
    risks: ["The wedge is a feature."],
    positionLabel: "challenge",
    fields: {
      targetedRoles: [...SPECIALIST_ROLES],
      questions: ["Which switching claim is evidenced?"],
    },
  });
  run = fill(run, "red_team", challenge);
  run = fill(run, "vc", specialist("vc", options.vcChanged ? "PASS" : "MAYBE", "rebuttal", options.vcChanged));
  run = fill(run, "customer", specialist("customer", options.customer ?? "skeptical", "rebuttal"));
  run = fill(run, "competitor", specialist("competitor", "crowded", "rebuttal"));
  run = fill(run, "engineer", specialist("engineer", options.engineer ?? "buildable", "rebuttal"));
  if (options.founder) {
    const asked = addFounderInput(run, options.founder);
    if (!asked.ok) throw new Error(asked.error.message);
    run = asked.value;
  }
  const requested = requestVerdict(run);
  if (!requested.ok) throw new Error(requested.error.message);
  return requested.value;
}

function payload(display: "GO" | "PIVOT" | "KILL", extra: Record<string, unknown> = {}) {
  const shared = sharedVerdictFor(display);
  const fields: Record<string, unknown> = {
    displayVerdict: display,
    confidence: display === "KILL" ? 28 : 64,
    demand: 7,
    demandReason: "Missed calls already lose booked visits.",
    buildability: 8,
    buildabilityReason: "Call routing can ship with a human fallback.",
    fundability: display === "KILL" ? 2 : 6,
    fundabilityReason: "Seat revenue is plausible only if clinics renew.",
    defensibility: 3,
    defensibilityReason: "Scheduling incumbents can copy a thin wrapper.",
    brutalSummary: "A real leak, still too easy to copy.",
    strongestEvidence: "Clinics already lose visits to unanswered calls.",
    strongestArgument: "Customer switching friction",
    outweighedArgument: "Engineer buildability optimism",
    weakestAssumption: "Clinics will leave their current scheduler.",
    biggestUnresolvedRisk: "No clinic has prepaid after a pilot.",
    whatChanged: extra.whatChanged ?? "The Red Team challenge did not change the conclusion.",
    evidenceWeighting: "Customer switching friction is grounded in the brief, while buildability does not prove anyone will switch.",
    killRisks: [
      "Clinics will not leave their scheduler.",
      "Incumbents can bundle the workflow.",
      "The first channel may not repeat.",
    ],
    debateChanged: extra.debateChanged ?? false,
    changeSource: extra.changeSource ?? "none",
    changeExcerpt: extra.changeExcerpt,
    concessionsCited: extra.concessionsCited,
    testParticipant: "independent clinic managers",
    testAction: "quote a prepaid monthly price for call booking",
    testObservable: "whether they accept a paid pilot",
    testSuccess: "3 of 10 managers accept a prepaid pilot",
    testFailure: "fewer than 2 managers accept a prepaid pilot",
    testDays: 7,
    mvpWorkflow: "a shared inbox that books one call type",
    mvpManual: "a human confirms the appointment",
    mvpMustWork: "the caller leaves with a booked slot",
    mvpHours: display === "KILL" ? 0 : 48,
    doNotBuild: display === "KILL",
    fatalObjection: "Nobody has shown they will pay to switch.",
    goPain: "The brief shows missed calls lose booked visits.",
    goBuildable: "A narrow call-booking workflow is buildable this week.",
    goSwitch: "Managers lose revenue they already count.",
    goRevenue: "A per-location subscription matches how clinics buy software.",
    goCompetition: "A workflow tied to their reminder list is survivable.",
    pivotDimension: "customer",
    pivotDirection: "Sell to clinic groups, not independent managers.",
    challengeReviewStatus: ["answered", "answered", "answered", "answered"],
    challengeReviewNote: [
      "The VC answered with recorded renewal evidence.",
      "The Customer answered with the brief's switching friction.",
      "The Competitor answered with the incumbent's bundling path.",
      "The Engineer answered with the human fallback.",
    ],
    formattedVerdict: extra.formattedVerdict,
    ...((extra.fields as object) ?? {}),
  };
  if (display !== "PIVOT") {
    delete fields.pivotDimension;
    delete fields.pivotDirection;
  }
  const decision: Record<string, unknown> = {
    verdict: shared,
    decisiveReasons: ["The recorded buyer evidence outweighs the build story."],
    disagreements: extra.disagreements ?? ["Customer and Engineer disagree on switching."],
    unresolvedRisks: ["No clinic has prepaid after a pilot."],
    nextSteps: ["Run the prepaid pilot test before writing more software."],
  };
  if (display === "PIVOT") decision.pivotDirection = fields.pivotDirection;
  return JSON.stringify({
    summary: "Committee judgment.",
    rationale: "Weight the switching evidence above the build story.",
    assumptions: [{ statement: "Demand beyond the brief is unproven.", grounding: "assumption" }],
    risks: fields.killRisks,
    positionLabel: shared,
    fields,
    decision,
  });
}

describe("Chair registration and mapping", () => {
  it("keeps GO/PIVOT/KILL mapped without translating VC positions or averaging scores", () => {
    const registry = createRoleRegistry();
    registerChair(registry);
    expect(registry.instructions("chair")).toBe(CHAIR_INSTRUCTIONS);
    expect(CHAIR_INSTRUCTIONS).toContain("Do not average specialist scores");
    expect(CHAIR_INSTRUCTIONS).toContain("Do not treat VC Gauntlet");
    expect(sharedVerdictFor("GO")).toBe("invest");
    expect(sharedVerdictFor("PIVOT")).toBe("pivot");
    expect(sharedVerdictFor("KILL")).toBe("pass");
    expect(displayVerdictFor("invest")).toBe("GO");
    expect(chairVerdictFromVcPosition("MAYBE")).toBeNull();
    expect(chairVerdictFromVcPosition("INVEST")).toBeNull();
    expect(chairVerdictFromScores([9, 9, 9, 9])).toBeNull();
  });
});

describe("Chair API integration", () => {
  for (const valid of [true, false]) {
    it(valid ? "renders the exact Chair format through the verdict endpoint" : "rejects legacy Chair output through the verdict endpoint", async () => {
      const run = { ...ready(), phase: "founder" as const, verdictRequested: false };
      storeRun(run);
      const raw = valid
        ? payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } })
        : JSON.stringify({ summary: "Generic pass", rationale: "Do not proceed", positionLabel: "pass", fields: {}, decision: { verdict: "pass" } });
      const provider = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: raw } }] }), { status: 200 }));
      vi.stubEnv("OPENAI_API_KEY", "test-only-key");
      vi.stubGlobal("fetch", provider);
      try {
        const req = Object.assign(Readable.from([JSON.stringify({ runId: run.id })]), { url: "/api/debate/verdict", method: "POST" });
        let responseBody = "";
        const res = { statusCode: 200, setHeader() {}, end(value: string) { responseBody = value; } };
        await handleDebateApi(req as never, res as never);
        const response = JSON.parse(responseBody) as { run: DebateRun };
        expect(provider).toHaveBeenCalledTimes(valid ? 1 : 2);
        expect(res.statusCode).toBe(valid ? 200 : 502);
        expect(response.run.lock).toBeNull();
        expect(response.run.messages.slice(0, run.messages.length)).toEqual(run.messages);
        if (valid) {
          expect(response.run.phase).toBe("complete");
          expect(response.run.messages.at(-1)?.body).toContain("FINAL VERDICT: KILL");
          expect(response.run.messages.at(-1)?.envelope?.fields.displayVerdict).toBe("KILL");
          expect(response.run.messages.at(-1)?.envelope?.decision?.verdict).toBe("pass");
        } else {
          expect(response.run.failure?.code).toBe("invalid_response");
          expect(response.run.messages).toHaveLength(run.messages.length);
        }
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    });
  }
});

describe("Chair verdicts", () => {
  for (const display of ["GO", "PIVOT", "KILL"] as const) {
    it(`records a provider ${display} verdict in the required format`, async () => {
      const run = ready({
        founder: display === "GO" ? "Three clinics prepaid annual contracts." : undefined,
        customer: "will not switch",
        engineer: "buildable",
      });
      const before = run.messages.length;
      const raw = payload(display, {
        disagreements: ["Customer will not switch. Engineer says it is buildable."],
        whatChanged: display === "GO"
          ? "Founder evidence changed the conclusion."
          : "The Red Team challenge did not change the conclusion.",
        debateChanged: display === "GO",
        changeSource: display === "GO" ? "founder" : "none",
        changeExcerpt: display === "GO" ? "Three clinics prepaid" : undefined,
        fields: display === "PIVOT"
          ? {}
          : {},
      });
      const parsed = JSON.parse(raw) as { fields: Record<string, unknown>; decision: Record<string, unknown> };
      if (display === "PIVOT") {
        parsed.fields.finalNote = "Sell to clinic groups, not independent managers. Stop pitching solo sites.";
        parsed.decision.pivotDirection = "Sell to clinic groups, not independent managers.";
        parsed.fields.pivotDirection = parsed.decision.pivotDirection;
      } else {
        parsed.fields.finalNote = display === "KILL"
          ? "Stop. Do not build this wedge."
          : "Run the prepaid test before you hire.";
      }
      const c = client(JSON.stringify(parsed));
      const result = await runChairTurn(run, c, createRoleRegistry({ chair: CHAIR_INSTRUCTIONS }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(c.calls).toBe(1);
      expect(c.last).toContain("Clinic intake copilot");
      expect(c.last).toContain("Which switching claim is evidenced?");
      expect(c.last).toContain("customer");
      expect(c.last).toContain("engineer");
      expect(result.value.messages.length).toBe(before + 1);
      const envelope = result.value.messages.at(-1)?.envelope;
      expect(envelope?.decision?.verdict).toBe(sharedVerdictFor(display));
      expect(envelope?.positionLabel).toBe(sharedVerdictFor(display));
      expect(envelope?.vc).toBeNull();
      const formatted = String(envelope?.fields.formattedVerdict);
      const read = parseFormattedChair(formatted);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.display).toBe(display);
      expect(formatted.indexOf("FINAL VERDICT")).toBeLessThan(formatted.indexOf("INVESTMENT CONFIDENCE"));
      expect(formatted.indexOf("FINAL COMMITTEE NOTE")).toBeGreaterThan(formatted.indexOf("RECOMMENDED 72-HOUR MVP"));
      expect(formatted).toContain("Demand: ");
      expect(formatted).toContain("Success:");
      expect(formatted).toContain("Failure:");
      expect(formatted).toContain("Within 7 days");
      if (display === "KILL") expect(formatted).toContain("Do not build");
      if (display === "PIVOT") expect(envelope?.decision?.pivotDirection).toContain("clinic groups");
      if (display === "GO") expect(formatted).toContain("Three clinics prepaid");
      else expect(formatted).toContain("The founder offered no defense.");
      expect(envelope?.decision?.verdict).not.toBe(chairVerdictFromVcPosition("MAYBE"));
    });
  }

  it("accepts the equivalent unchanged-conclusion wording observed in live output", () => {
    const result = normalizeChairPayload(ready(), payload("KILL", { whatChanged: "The conclusion did not change.", fields: { finalNote: "Stop. Do not build this wedge." } }));
    expect(result.ok).toBe(true);
    const ambiguous = normalizeChairPayload(ready(), payload("KILL", { whatChanged: "The evidence changed the conclusion.", fields: { finalNote: "Stop. Do not build this wedge." } }));
    expect(ambiguous.ok).toBe(false);
  });

  it("accepts an explicit unchanged conclusion and rejects a blind average", () => {
    const run = ready();
    const held = normalizeChairPayload(run, payload("KILL", {
      fields: { finalNote: "Stop. Do not build this wedge." },
    }));
    expect(held.ok).toBe(true);
    if (held.ok) expect(held.formatted).toContain("did not change the conclusion");

    const averaged = JSON.parse(payload("KILL", {
      fields: { finalNote: "Stop. Do not build this wedge." },
    })) as { fields: Record<string, string> };
    averaged.fields.evidenceWeighting = "Average of the specialist scores.";
    const rejected = normalizeChairPayload(run, JSON.stringify(averaged));
    expect(rejected.ok).toBe(false);
  });

  it("rejects an invented concession and a VC token used as the Chair label", () => {
    const run = ready();
    const conceded = JSON.parse(payload("PIVOT")) as {
      fields: Record<string, unknown>;
      decision: Record<string, unknown>;
    };
    conceded.fields.whatChanged = "Customer conceded the buyer is wrong.";
    conceded.fields.debateChanged = true;
    conceded.fields.changeSource = "customer";
    conceded.fields.changeExcerpt = "customer says skeptical";
    conceded.fields.concessionsCited = ["customer"];
    conceded.fields.finalNote = "Sell to clinic groups, not independent managers.";
    expect(normalizeChairPayload(run, JSON.stringify(conceded)).ok).toBe(false);

    const copied = JSON.parse(payload("GO")) as { positionLabel: string };
    copied.positionLabel = "INVEST";
    expect(normalizeChairPayload(run, JSON.stringify(copied)).ok).toBe(false);
  });
});

describe("Chair recovery", () => {
  it("returns incomplete context without a score or verdict", async () => {
    const run = createRun(brief());
    expect(chairContextGap(run)).toMatch(/missing/i);
    const c = client(payload("KILL"));
    const missingStage = await runChairTurn(run, c, createRoleRegistry({ chair: CHAIR_INSTRUCTIONS }));
    expect(missingStage.ok).toBe(false);
    if (!missingStage.ok) expect(missingStage.error.code).toBe("incomplete_context");
    expect(c.calls).toBe(0);
    expect(missingStage.value.messages.some((message) => message.stage === "verdict")).toBe(false);

    const broken = createRun({ ...brief(), idea: "short" });
    const missingBrief = await runChairTurn(broken, c, createRoleRegistry({ chair: CHAIR_INSTRUCTIONS }));
    expect(missingBrief.ok).toBe(false);
    if (!missingBrief.ok) expect(missingBrief.error.code).toBe("incomplete_context");
    expect(c.calls).toBe(0);
  });

  it("does not call the provider before the explicit verdict request", async () => {
    let run = ready();
    run = { ...run, phase: "founder", verdictRequested: false };
    const c = client(payload("KILL"));
    const result = await runChairTurn(run, c, createRoleRegistry({ chair: CHAIR_INSTRUCTIONS }));
    expect(result.ok).toBe(false);
    expect(c.calls).toBe(0);
    expect(result.value.messages.some((message) => message.stage === "verdict")).toBe(false);
  });

  it("preserves the debate when credentials, timeout, provider, or malformed output fail", async () => {
    const registry = createRoleRegistry({ chair: CHAIR_INSTRUCTIONS });
    const base = ready();
    const count = base.messages.length;
    const missing = await runChairTurn(base, null, registry);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("missing_credentials");
    expect(missing.value.messages).toHaveLength(count);

    const timed = await runChairTurn(
      ready(),
      client(Object.assign(new Error("The AI provider timed out."), { code: "timeout" })),
      registry,
    );
    expect(timed.ok).toBe(false);
    if (!timed.ok) expect(timed.error.code).toBe("timeout");
    expect(timed.value.messages).toHaveLength(count);

    const failed = await runChairTurn(
      ready(),
      client(Object.assign(new Error("The AI provider returned an error."), { code: "provider_failure" })),
      registry,
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe("provider_failure");

    const malformed = await runChairTurn(ready(), client("{not json"), registry);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.code).toBe("invalid_response");
    expect(malformed.value.messages).toHaveLength(count);
    expect(malformed.value.phase).not.toBe("complete");
  });

  it("rejects out-of-range scores, missing sections, and inconsistent verdicts", () => {
    const run = ready();
    const high = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } })) as {
      fields: Record<string, unknown>;
      decision: Record<string, unknown>;
    };
    high.fields.confidence = 140;
    expect(normalizeChairPayload(run, JSON.stringify(high)).ok).toBe(false);

    const missing = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } })) as {
      fields: Record<string, unknown>;
    };
    delete missing.fields.brutalSummary;
    expect(normalizeChairPayload(run, JSON.stringify(missing)).ok).toBe(false);

    const inconsistent = JSON.parse(payload("GO")) as {
      fields: Record<string, unknown>;
      decision: Record<string, unknown>;
    };
    inconsistent.fields.displayVerdict = "GO";
    inconsistent.decision.verdict = "pass";
    inconsistent.fields.finalNote = "Run the prepaid test before you hire.";
    expect(normalizeChairPayload(run, JSON.stringify(inconsistent)).ok).toBe(false);

    const quoted = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } })) as {
      fields: Record<string, unknown>;
    };
    quoted.fields.formattedVerdict = "FINAL VERDICT: GO\n\nINVESTMENT CONFIDENCE: 10%";
    expect(normalizeChairPayload(run, JSON.stringify(quoted)).ok).toBe(false);
  });

  it("round-trips a normalized verdict through the shared envelope", () => {
    const run = ready({ customer: "will not switch", engineer: "buildable" });
    const normalized = normalizeChairPayload(run, payload("PIVOT", {
      disagreements: ["Customer will not switch. Engineer says it is buildable."],
      fields: { finalNote: "Sell to clinic groups, not independent managers." },
    }));
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    const parsed = parseContribution("chair", "verdict", normalized.raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.decision?.verdict).toBe("pivot");
    expect(parsed.value.positionLabel).toBe("pivot");
    expect(String(parsed.value.fields.displayVerdict)).toBe("PIVOT");
    expect(parsed.value.summary).toContain("FINAL VERDICT: PIVOT");
    expect(parsed.value.summary).not.toContain("MAYBE");
  });

  it("accepts disagreement specialist names case-insensitively or as role ids, without inventing names", () => {
    const run = ready({ customer: "will not switch", engineer: "buildable" });
    const lower = normalizeChairPayload(run, payload("KILL", {
      disagreements: ["customer remains skeptical while engineer stays buildable."],
      fields: { finalNote: "Stop. Do not build this wedge." },
    }));
    expect(lower.ok, JSON.stringify(lower)).toBe(true);

    const ids = normalizeChairPayload(run, payload("KILL", {
      disagreements: ["vc and competitor still diverge on whether this is fundable."],
      fields: { finalNote: "Stop. Do not build this wedge." },
    }));
    expect(ids.ok, JSON.stringify(ids)).toBe(true);

    const unnamed = normalizeChairPayload(run, payload("KILL", {
      disagreements: ["The buyer and the builder still diverge on switching."],
      fields: { finalNote: "Stop. Do not build this wedge." },
    }));
    expect(unnamed.ok).toBe(false);
    if (!unnamed.ok) expect(unnamed.message).toMatch(/resolve the specialists' disagreement/i);
  });
});


describe("Chair attribution across the full transcript", () => {
  it("accepts a quoted later rebuttal and rejects a quote assigned to the wrong agent", () => {
    const run = ready();
    const rebuttal = run.messages.find((message) => message.speaker === "customer" && message.stage === "rebuttal")!;
    rebuttal.body = "Customer revised adoption after the payment challenge.";
    rebuttal.envelope!.summary = rebuttal.body;
    const raw = payload("PIVOT", { fields: { finalNote: "Sell to clinic groups, not independent managers." }, debateChanged: true, changeSource: "customer", changeExcerpt: "revised adoption after the payment challenge", whatChanged: "The Customer rebuttal changed the conclusion by exposing payment uncertainty." });
    const result = normalizeChairPayload(run, raw);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(normalizeChairPayload(run, raw.replace('"changeSource":"customer"', '"changeSource":"vc"')).ok).toBe(false);
  });
});

describe("Chair shape normalisation", () => {
  it("accepts the whole payload wrapped one level deeper under a key such as chair or verdict", () => {
    const run = ready();
    const base = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }));
    for (const key of ["chair", "verdict", "output", "response", "result", "payload", "data", "content"]) {
      const result = normalizeChairPayload(run, JSON.stringify({ [key]: base }));
      expect(result.ok, `wrapper "${key}": ${JSON.stringify(result)}`).toBe(true);
    }
  });

  it("accepts a wrapped envelope even when a sibling summary is present, and accepts two wrapper levels", () => {
    const run = ready();
    const base = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }));
    const withSibling = normalizeChairPayload(
      run,
      JSON.stringify({ summary: "Committee judgment.", chair: base }),
    );
    expect(withSibling.ok, JSON.stringify(withSibling)).toBe(true);
    if (withSibling.ok) {
      const parsed = JSON.parse(withSibling.raw) as { fields: { displayVerdict: string }; decision: { verdict: string } };
      expect(parsed.fields.displayVerdict).toBe("KILL");
      expect(parsed.decision.verdict).toBe("pass");
    }

    const double = normalizeChairPayload(run, JSON.stringify({ output: { chair: base } }));
    expect(double.ok, JSON.stringify(double)).toBe(true);
  });

  it("accepts biggestUnresolvedRisk that matches decision.unresolvedRisks under case or whitespace drift", () => {
    const run = ready();
    const raw = JSON.parse(
      payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }),
    ) as { fields: Record<string, unknown>; decision: { unresolvedRisks: string[] } };
    raw.fields.biggestUnresolvedRisk = "No clinic has prepaid after a pilot.";
    raw.decision.unresolvedRisks = ["no clinic has  prepaid after a pilot"];
    const result = normalizeChairPayload(run, JSON.stringify(raw));
    expect(result.ok, JSON.stringify(result)).toBe(true);

    raw.decision.unresolvedRisks = ["Willingness to pay is still entirely unproven."];
    const rejected = normalizeChairPayload(run, JSON.stringify(raw));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.message).toMatch(/biggest unresolved risk must appear/i);
  });

  it("accepts fields flattened onto the top-level record instead of nested under fields", () => {
    const run = ready();
    const base = JSON.parse(
      payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }),
    ) as { fields: Record<string, unknown> } & Record<string, unknown>;
    const { fields, ...rest } = base;
    const flattened = { ...rest, ...fields };
    const result = normalizeChairPayload(run, JSON.stringify(flattened));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts decision fields flattened onto the top-level record instead of nested under decision", () => {
    const run = ready();
    const base = JSON.parse(
      payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }),
    ) as { decision: Record<string, unknown> } & Record<string, unknown>;
    const { decision, ...rest } = base;
    const flattened = { ...rest, ...decision };
    const result = normalizeChairPayload(run, JSON.stringify(flattened));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts decision supplied as a bare verdict string alongside flattened decision arrays", () => {
    const run = ready();
    const base = JSON.parse(
      payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } }),
    ) as { decision: { verdict: string; decisiveReasons: string[]; disagreements: string[]; unresolvedRisks: string[]; nextSteps: string[] } } & Record<string, unknown>;
    const { decision, ...rest } = base;
    const flattened = {
      ...rest,
      decisiveReasons: decision.decisiveReasons,
      disagreements: decision.disagreements,
      unresolvedRisks: decision.unresolvedRisks,
      nextSteps: decision.nextSteps,
      decision: decision.verdict,
    };
    const result = normalizeChairPayload(run, JSON.stringify(flattened));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("still rejects a response with no recoverable fields or decision", () => {
    const run = ready();
    const result = normalizeChairPayload(run, JSON.stringify({ summary: "A verdict was reached.", rationale: "Trust me, it is a KILL." }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/missing structured fields/i);
  });

  it("still rejects a non-object response", () => {
    const run = ready();
    const result = normalizeChairPayload(run, JSON.stringify("It is a clear PASS."));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/must be a JSON object/i);
  });
});

describe("Chair concession attribution", () => {
  it("accepts bare prose use of 'conceded' that is not attributed to a named specialist", () => {
    const run = ready();
    const raw = JSON.parse(payload("KILL", { fields: { finalNote: "Stop. Do not build this wedge." } })) as {
      fields: Record<string, unknown>;
    };
    raw.fields.whatChanged = "The debate did not change the conclusion, despite points conceded in earlier rounds.";
    delete raw.fields.concessionsCited;
    const result = normalizeChairPayload(run, JSON.stringify(raw));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("still rejects a concession attributed to a named specialist without concessionsCited", () => {
    const run = ready();
    const raw = JSON.parse(payload("PIVOT")) as { fields: Record<string, unknown> };
    raw.fields.whatChanged = "Customer conceded the buyer is wrong.";
    raw.fields.debateChanged = true;
    raw.fields.changeSource = "customer";
    raw.fields.changeExcerpt = "customer says skeptical";
    raw.fields.finalNote = "Sell to clinic groups, not independent managers.";
    delete raw.fields.concessionsCited;
    const result = normalizeChairPayload(run, JSON.stringify(raw));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/invented a concession/i);
  });

  it("still rejects an invented concession attributed to a specialist who made none, even when cited", () => {
    const run = ready();
    const conceded = JSON.parse(payload("PIVOT")) as { fields: Record<string, unknown> };
    conceded.fields.whatChanged = "Engineer conceded the build estimate was wrong.";
    conceded.fields.debateChanged = true;
    conceded.fields.changeSource = "engineer";
    conceded.fields.changeExcerpt = "engineer says buildable";
    conceded.fields.concessionsCited = ["engineer"];
    conceded.fields.finalNote = "Sell to clinic groups, not independent managers.";
    const result = normalizeChairPayload(run, JSON.stringify(conceded));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/invented a concession/i);
  });
});

/** A legacy record whose rebuttal predates the required challengeAnswer field. */
function withoutAnswer(run: DebateRun, role: (typeof SPECIALIST_ROLES)[number]): DebateRun {
  return {
    ...run,
    messages: run.messages.map((message) => {
      if (message.speaker !== role || message.stage !== "rebuttal" || !message.envelope) return message;
      const fields = { ...message.envelope.fields };
      delete fields.challengeAnswer;
      return { ...message, envelope: { ...message.envelope, fields } };
    }),
  };
}

function challengedRun(answers: Partial<Record<(typeof SPECIALIST_ROLES)[number], string>>): DebateRun {
  let run = createRun(brief());
  for (const role of SPECIALIST_ROLES) {
    run = fill(run, role, specialist(role, role === "vc" ? "MAYBE" : "skeptical", "assessment"));
  }
  run = fill(run, "red_team", JSON.stringify({
    summary: "Every specialist decision rests on an untested buyer.",
    rationale: "Each challenge names a recorded decision and a concrete counter-case.",
    assumptions: [{ statement: "No clinic has paid.", grounding: "unknown" }],
    risks: ["The wedge is a feature."],
    positionLabel: "challenge",
    fields: {
      challengeStatus: ["substantive", "substantive", "substantive", "substantive"],
      challengeTarget: [...SPECIALIST_ROLES],
      challengeDecision: SPECIALIST_ROLES.map((role) => `${role} says skeptical about switching cost.`),
      challengeScore: ["58/100", "unavailable", "2/100", "unavailable"],
      challengeCounterCase: SPECIALIST_ROLES.map((role) => `A clinic that keeps its scheduler undercuts the ${role} decision.`),
      challengeQuestion: SPECIALIST_ROLES.map((role) => `Which recorded fact supports the ${role} decision?`),
      targetedRoles: [...SPECIALIST_ROLES],
      questions: SPECIALIST_ROLES.map((role) => `Which recorded fact supports the ${role} decision?`),
    },
  }));
  for (const role of SPECIALIST_ROLES) {
    const rebuttal = JSON.parse(specialist(role, role === "vc" ? "MAYBE" : "skeptical", "rebuttal")) as { fields: Record<string, unknown> };
    rebuttal.fields.challengeAnswer = answers[role] ?? "placeholder";
    run = fill(run, role, JSON.stringify(rebuttal));
    if (!answers[role]) run = withoutAnswer(run, role);
  }
  const requested = requestVerdict(run);
  if (!requested.ok) throw new Error(requested.error.message);
  return requested.value;
}

const ALL_ANSWERED = {
  vc: "Renewal is unproven, so the score holds.",
  customer: "The brief records lost visits, not payment.",
  competitor: "Incumbents can bundle booking within a quarter.",
  engineer: "A human fallback covers failed calls.",
};

function review(statuses: string[], fields: Record<string, unknown> = {}) {
  return payload("KILL", {
    fields: {
      finalNote: "Stop. Do not build this wedge.",
      challengeReviewStatus: statuses,
      challengeReviewNote: SPECIALIST_ROLES.map((role) => `The ${role} reply was judged on recorded evidence.`),
      ...fields,
    },
  });
}

describe("Chair review of Red Team challenges", () => {
  it("records every answered challenge in the RED TEAM CHALLENGES section", () => {
    const result = normalizeChairPayload(challengedRun(ALL_ANSWERED), review(["answered", "answered", "answered", "answered"]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.formatted).toContain("RED TEAM CHALLENGES");
    expect(result.formatted).toContain("Every Red Team challenge was answered.");
    expect(result.formatted.indexOf("RED TEAM CHALLENGES")).toBeGreaterThan(result.formatted.indexOf("WHAT CHANGED DURING DEBATE"));
  });

  it("names an unanswered challenge and requires its dimension reason to address that specialist", () => {
    const run = challengedRun({ ...ALL_ANSWERED, customer: undefined });
    const claimed = normalizeChairPayload(run, review(["answered", "answered", "answered", "answered"]));
    expect(claimed.ok).toBe(false);
    if (!claimed.ok) expect(claimed.message).toMatch(/Customer rebuttal gave no challengeAnswer/);

    const unnamed = normalizeChairPayload(run, review(["answered", "unanswered", "answered", "answered"]));
    expect(unnamed.ok).toBe(false);
    if (!unnamed.ok) expect(unnamed.message).toMatch(/demandReason must name the Customer/);

    const named = normalizeChairPayload(run, review(["answered", "unanswered", "answered", "answered"], {
      demandReason: "The Customer never said who pays, so demand stays unproven.",
    }));
    expect(named.ok).toBe(true);
    if (named.ok) expect(named.formatted).toContain("Unanswered or weakly answered: Customer (unanswered).");
  });

  it("names a weak answer and rejects an answered challenge marked unanswered", () => {
    const run = challengedRun(ALL_ANSWERED);
    const unnamed = normalizeChairPayload(run, review(["answered", "answered", "weak", "answered"]));
    expect(unnamed.ok).toBe(false);
    const weak = normalizeChairPayload(run, review(["answered", "answered", "weak", "answered"], {
      defensibilityReason: "The Competitor's bundling answer gave no timeline evidence.",
    }));
    expect(weak.ok).toBe(true);
    if (weak.ok) expect(weak.formatted).toContain("Unanswered or weakly answered: Competitor (weak).");

    const wrong = normalizeChairPayload(run, review(["unanswered", "answered", "answered", "answered"], {
      fundabilityReason: "The VC did not answer.",
    }));
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.message).toMatch(/VC rebuttal answered its challenge/);
  });

  it("accepts plural and role-word names such as VCs, investor, and engineering", () => {
    const run = challengedRun(ALL_ANSWERED);
    for (const [fundabilityReason, buildabilityReason] of [
      ["VCs got no answer on renewal after the audit.", "Engineering never showed calls fail safely."],
      ["The investor answer on renewal was thin.", "The engineers gave no fallback evidence."],
    ]) {
      const result = normalizeChairPayload(run, review(["weak", "answered", "answered", "weak"], { fundabilityReason, buildabilityReason }));
      expect(result.ok, result.ok ? "" : result.message).toBe(true);
    }
    const unnamed = normalizeChairPayload(run, review(["weak", "answered", "answered", "answered"], {
      fundabilityReason: "Renewal after the audit is unproven.",
    }));
    expect(unnamed.ok).toBe(false);
  });

  it("requires four review entries and shows every challenge and answer in the Chair dossier", async () => {
    const run = challengedRun({ ...ALL_ANSWERED, engineer: undefined });
    expect(normalizeChairPayload(run, review(["answered", "answered", "answered"])).ok).toBe(false);
    const c = client(review(["answered", "answered", "answered", "unanswered"], {
      buildabilityReason: "The Engineer never answered whether calls fail safely.",
    }));
    const result = await runChairTurn(run, c, createRoleRegistry({ chair: CHAIR_INSTRUCTIONS }));
    expect(result.ok).toBe(true);
    expect(c.last).toContain("RED TEAM CHALLENGES AND ANSWERS");
    expect(c.last).toContain("Which recorded fact supports the customer decision?");
    expect(c.last).toContain("The brief records lost visits, not payment.");
    expect(c.last).toContain("UNANSWERED");
  });
});
