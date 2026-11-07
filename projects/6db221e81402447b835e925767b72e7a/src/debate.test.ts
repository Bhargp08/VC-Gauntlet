import { describe, expect, it } from "vitest";
import { validateBrief, type IdeaBrief } from "./brief";
import { SPECIALIST_ROLES, type RoleId, type SpecialistRole } from "./contract";
import {
  addFounderInput,
  beginTurn,
  attachRejectionDebug,
  completeTurn,
  contextSnapshot,
  createRun,
  failTurn,
  ledgerFor,
  publicDebateRun,
  renderContext,
  requestVerdict,
  retryTurn,
  type DebateRun,
} from "./debate";

function brief(idea: string): IdeaBrief {
  const result = validateBrief({
    idea,
    problem: "The current workflow wastes skilled time.",
    targetCustomer: "Operators at independent clinics",
    solution: "Software that removes the repetitive step.",
    businessModel: "Seat-based monthly subscription",
  });
  if (!result.ok) throw new Error("brief fixture invalid");
  return result.value;
}

function envelope(role: RoleId, extra: Record<string, unknown> = {}) {
  const vcFields = {
    score: 46,
    investmentPosition: "MAYBE",
    strongestInvestmentCase: "The pain is frequent and budgeted.",
    biggestFundabilityRisk: "It may stay a service.",
    marketSizeConcern: "Independent clinics may be too small a market.",
    first100Users: "Use the founder's clinic network.",
    defensibilityConcern: "Incumbent clinic software can ship the same intake flow.",
    killShotQuestion: "Who renews after month three?",
    oneLineVerdict: "Promising wedge, unproven scale.",
  };
  const competitorFields = {
    threatScore: 2,
    stance: "COPYABLE_FEATURE",
    incumbent: "Scheduling incumbents",
    crushPlan: "Bundle the intake step into the existing clinic suite and make it free.",
    weakMoat: "No proprietary clinic data and no workflow lock-in.",
    copyabilityRisk: "A larger company can recreate the core feature in a sprint.",
    distributionDisadvantage: "The incumbent already owns the clinic relationship.",
    dangerousMove: "Exclusive clinic-network data the incumbent cannot see.",
    founderQuestion: "What do you own if the incumbent bundles this?",
    verdict: "This is a feature, not a company.",
  };
  return JSON.stringify({
    summary: `${role} weighs ${extra.summary ?? "the submitted idea"}.`,
    rationale: "The argument follows from the brief, not a generic market claim.",
    assumptions: [
      {
        statement: "Demand beyond the founder's network is unproven.",
        grounding: "assumption",
      },
    ],
    risks: ["The first channel may not repeat."],
    positionLabel:
      role === "vc" ? "MAYBE" : role === "competitor" ? "COPYABLE_FEATURE" : role === "chair" ? "pass" : "skeptical",
    fields:
      role === "vc"
        ? vcFields
        : role === "competitor"
          ? competitorFields
          : role === "red_team"
            ? { targetedRoles: [...SPECIALIST_ROLES], questions: ["Which claim is evidenced?"] }
            : {},
    changed: extra.changed,
    changeReason: extra.changeReason,
    decision: extra.decision,
    ...("summary" in extra ? { summary: extra.summary } : {}),
  });
}

function finish(run: DebateRun, role: RoleId, raw: string): DebateRun {
  const started = beginTurn(run, role);
  expect(started.ok).toBe(true);
  if (!started.ok) return run;
  const done = completeTurn(started.value, raw);
  expect(done.ok).toBe(true);
  if (!done.ok) return started.value;
  return done.value;
}

function throughFounder(idea: string): DebateRun {
  let run = createRun(brief(idea));
  for (const role of SPECIALIST_ROLES) {
    run = finish(run, role, envelope(role));
  }
  expect(run.phase).toBe("challenge");
  run = finish(run, "red_team", envelope("red_team"));
  expect(run.phase).toBe("rebuttals");
  for (const role of SPECIALIST_ROLES) {
    run = finish(
      run,
      role,
      envelope(role, { changed: false, changeReason: "The challenge did not change the evidence." }),
    );
  }
  expect(run.phase).toBe("founder");
  return run;
}

describe("debate order and recovery", () => {
  it("blocks the Chair until required stages finish and keeps initial positions", () => {
    let run = createRun(brief("Clinic intake copilot"));
    expect(requestVerdict(run).ok).toBe(false);
    run = finish(run, "vc", envelope("vc"));
    expect(run.messages[0]?.envelope?.vc?.investmentPosition).toBe("MAYBE");
    expect(beginTurn(run, "red_team").ok).toBe(false);
    for (const role of SPECIALIST_ROLES.slice(1)) run = finish(run, role, envelope(role));
    run = finish(run, "red_team", envelope("red_team"));
    expect(requestVerdict(run).ok).toBe(false);
    const initial = run.messages.filter((message) => message.stage === "assessment");
    for (const role of SPECIALIST_ROLES) {
      run = finish(
        run,
        role,
        envelope(role, { changed: true, changeReason: "The challenge exposed a weaker buyer." }),
      );
    }
    expect(run.messages.filter((message) => message.stage === "assessment")).toEqual(initial);
    expect(requestVerdict(run).ok).toBe(true);
  });

  it("includes a founder clarification in later context and isolates a fresh run", () => {
    let run = throughFounder("Warehouse slotting tool");
    const asked = addFounderInput(run, "We already have three paid pilots.");
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;
    const started = beginTurn(asked.value, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const prompt = renderContext(contextSnapshot(started.value));
    expect(prompt).toContain("Warehouse slotting tool");
    expect(prompt).toContain("We already have three paid pilots.");
    const fresh = createRun(brief("A completely different pet pharmacy"));
    expect(fresh.id).not.toBe(run.id);
    expect(renderContext(contextSnapshot(fresh))).not.toContain("three paid pilots");
    expect(renderContext(contextSnapshot(fresh))).toContain("pet pharmacy");
  });

  it("retries a failed stage without duplicating a successful contribution", () => {
    let run = createRun(brief("Field service dispatch"));
    run = finish(run, "vc", envelope("vc"));
    const started = beginTurn(run, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const failed = failTurn(started.value, {
      code: "provider_failure",
      message: "The AI provider returned an error.",
      role: "customer",
    });
    expect(failed.messages).toHaveLength(1);
    expect(requestVerdict(failed).ok).toBe(false);
    expect(beginTurn(failed, "customer").ok).toBe(false);
    const retried = retryTurn(failed);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    run = finish(retried.value, "customer", envelope("customer"));
    expect(run.messages.filter((message) => message.speaker === "vc")).toHaveLength(1);
    expect(run.messages.filter((message) => message.speaker === "customer")).toHaveLength(1);
  });

  it("rejects overlapping generations", () => {
    const run = createRun(brief("Local services marketplace"));
    const started = beginTurn(run, "engineer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(beginTurn(started.value, "vc").ok).toBe(false);
  });

  it("keeps a rejected attempt out of the transcript and the public run", () => {
    const started = beginTurn(createRun(brief("Clinic intake copilot")), "competitor");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const diagnosed = attachRejectionDebug(started.value, [{
      role: "competitor",
      stage: "assessment",
      reason: "The model response was not valid JSON.",
      raw: "SECRET_RAW",
    }]);
    expect(diagnosed.messages).toHaveLength(0);
    expect(diagnosed.debug?.rejections[0]?.raw).toBe("SECRET_RAW");
    const published = publicDebateRun(diagnosed);
    expect("debug" in published).toBe(false);
    expect(JSON.stringify(published)).not.toContain("SECRET_RAW");
    const recovered = completeTurn(diagnosed, envelope("competitor"));
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.value.messages).toHaveLength(1);
    expect(recovered.value.debug).toBeUndefined();
    expect(JSON.stringify(recovered.value)).not.toContain("SECRET_RAW");
  });

  it("does not record a verdict when the Chair response is invalid", () => {
    let run = throughFounder("Niche newsletter studio");
    const requested = requestVerdict(run);
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;
    const started = beginTurn(requested.value, "chair");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const failed = completeTurn(started.value, "{not json");
    expect(failed.ok).toBe(false);
    expect(failed.value.phase).not.toBe("complete");
    expect(failed.value.messages.some((message) => message.stage === "verdict")).toBe(false);
    const role: SpecialistRole = "vc";
    expect(failed.value.messages.some((message) => message.speaker === role)).toBe(true);
  });
});

describe("deduction ledger final-score bound", () => {
  const scoreField: Record<SpecialistRole, string> = {
    vc: "score",
    competitor: "threatScore",
    customer: "adoptionScore",
    engineer: "feasibilityScore",
  };

  function minimalAssessment(role: SpecialistRole, score: number, positionLabel: string): string {
    const fields: Record<string, unknown> = { [scoreField[role]]: score };
    if (role === "vc") {
      Object.assign(fields, {
        investmentPosition: positionLabel, strongestInvestmentCase: "x", biggestFundabilityRisk: "x",
        marketSizeConcern: "x", first100Users: "x", defensibilityConcern: "x", killShotQuestion: "x", oneLineVerdict: "x",
      });
    }
    if (role === "competitor") {
      Object.assign(fields, {
        stance: positionLabel, incumbent: "x", crushPlan: "x", weakMoat: "x", copyabilityRisk: "x",
        distributionDisadvantage: "x", dangerousMove: "x", founderQuestion: "x", verdict: "x",
      });
    }
    return JSON.stringify({
      summary: `${role} weighs the idea.`,
      rationale: "The argument follows from the brief.",
      assumptions: [{ statement: "Demand beyond the founder's network is unproven.", grounding: "assumption" }],
      risks: ["The first channel may not repeat."],
      positionLabel,
      fields,
    });
  }

  function rebuttal(
    role: SpecialistRole,
    score: number,
    positionLabel: string,
    changed: boolean,
    changeReason: string,
    extra: Record<string, unknown> = {},
  ): string {
    const fields: Record<string, unknown> = { [scoreField[role]]: score };
    if (role === "vc") {
      Object.assign(fields, {
        investmentPosition: positionLabel, strongestInvestmentCase: "x", biggestFundabilityRisk: "x",
        marketSizeConcern: "x", first100Users: "x", defensibilityConcern: "x", killShotQuestion: "x", oneLineVerdict: "x",
        challengeReference: "the challenge",
      });
    }
    if (role === "competitor") {
      Object.assign(fields, {
        stance: positionLabel, incumbent: "x", crushPlan: "x", weakMoat: "x", copyabilityRisk: "x",
        distributionDisadvantage: "x", dangerousMove: "x", founderQuestion: "x", verdict: "x",
        challengeReference: "the challenge",
      });
    }
    return JSON.stringify({
      summary: `${role} answers the challenge.`,
      rationale: "The rebuttal follows from the brief.",
      assumptions: [{ statement: "Demand beyond the founder's network is unproven.", grounding: "assumption" }],
      risks: ["The first channel may not repeat."],
      positionLabel,
      changed,
      changeReason,
      fields,
      ...extra,
    });
  }

  function redTeamChallenge(target: SpecialistRole, flawType: string, points: number): string {
    const idx = SPECIALIST_ROLES.indexOf(target);
    const unavailable4 = SPECIALIST_ROLES.map(() => "unavailable");
    const at = (value: string) => unavailable4.map((v, i) => (i === idx ? value : v));
    return JSON.stringify({
      summary: "The challenge targets an unsourced estimate.",
      rationale: "x",
      assumptions: [],
      risks: ["A confident score can hide an untested claim."],
      positionLabel: "challenge",
      fields: {
        targetedRoles: [target],
        questions: ["What evidence backs this?"],
        challengeStatus: at("substantive"),
        challengeTarget: [...SPECIALIST_ROLES],
        challengeSource: at(`${target}-source`),
        challengeClaim: at("claim text"),
        challengeAnchor: at("the stated figure"),
        challengeWhy: at("No source backs this specific number at all."),
        challengeMust: at("A sourced estimate must survive direct scrutiny."),
        challengeUnavailable: at("unavailable"),
        challengeFlawType: at(flawType),
        challengeSupportsScore: at(points > 0 ? "true" : "false"),
        contradictionStatus: "none",
        contradictionAgents: [],
        contradictionSources: [],
        contradictionAnchors: [],
        contradictionExplanation: "There is no contradiction in the supplied claims.",
      },
    });
  }

  function runWithChallenge(target: SpecialistRole, flawType: string): DebateRun {
    let run = createRun(brief("Clinic intake copilot"));
    run = finish(run, "vc", minimalAssessment("vc", 50, "MAYBE"));
    run = finish(run, "customer", minimalAssessment("customer", 60, "warm"));
    run = finish(run, "competitor", minimalAssessment("competitor", 70, "COPYABLE_FEATURE"));
    run = finish(run, "engineer", minimalAssessment("engineer", 80, "buildable"));
    run = finish(run, "red_team", redTeamChallenge(target, flawType, 15));
    return run;
  }

  it("rejects a rebuttal whose revised score exceeds the unrecovered deduction bound", () => {
    const run = runWithChallenge("customer", "unsupported_load_bearing_claim");
    expect(ledgerFor(run, "customer")).toEqual([
      expect.objectContaining({ points: 15, targetRole: "customer" }),
    ]);
    const started = beginTurn(run, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Opening 60, deduction 15 -> bound 45. 55 exceeds it.
    const rejected = completeTurn(
      started.value,
      rebuttal("customer", 55, "warm", true, "Revised down somewhat after the challenge."),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toMatch(/unrecovered deduction bound/i);
  });

  it("accepts a rebuttal score at or below the bound", () => {
    const run = runWithChallenge("customer", "unsupported_load_bearing_claim");
    const started = beginTurn(run, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const accepted = completeTurn(
      started.value,
      rebuttal("customer", 45, "warm", true, "Revised down to the unrecovered bound after the challenge."),
    );
    expect(accepted.ok).toBe(true);
  });

  it("restores the full bound once the entry is resolved with a structurally valid resolution", () => {
    const run = runWithChallenge("customer", "unsupported_load_bearing_claim");
    const started = beginTurn(run, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const recovered = completeTurn(
      started.value,
      rebuttal("customer", 60, "warm", false, "The flawed claim was withdrawn; the opening score stands.", {
        ledgerResolutions: [{ entryId: "customer:challenge", type: "conceded_rescore", claimWithdrawn: true }],
      }),
    );
    expect(recovered.ok, JSON.stringify(recovered.ok ? "" : recovered.error)).toBe(true);
  });

  it("applies the same subtraction rule to the Competitor's threatScore", () => {
    const run = runWithChallenge("competitor", "mislabeled_evidence");
    expect(ledgerFor(run, "competitor")).toEqual([
      expect.objectContaining({ points: 25, targetRole: "competitor" }),
    ]);
    const started = beginTurn(run, "competitor");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Opening 70, deduction 25 -> bound 45. 50 exceeds it.
    const rejected = completeTurn(
      started.value,
      rebuttal("competitor", 50, "COPYABLE_FEATURE", true, "Revised down after the challenge."),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toMatch(/unrecovered deduction bound/i);
    const accepted = completeTurn(
      started.value,
      rebuttal("competitor", 45, "COPYABLE_FEATURE", true, "Revised down to the bound after the challenge."),
    );
    expect(accepted.ok).toBe(true);
  });
});
