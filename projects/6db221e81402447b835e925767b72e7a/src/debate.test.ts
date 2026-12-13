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
  publicDebateRun,
  renderContext,
  requestVerdict,
  retryTurn,
  type DebateRun,
} from "./debate";


function answered(raw: string): string {
  const parsed = JSON.parse(raw) as { changed?: unknown; fields?: Record<string, unknown> };
  if (parsed.changed === undefined) return raw;
  return JSON.stringify({ ...parsed, fields: { challengeAnswer: "The challenge is answered from the brief.", ...parsed.fields } });
}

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
  const done = completeTurn(started.value, answered(raw));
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

describe("rebuttal rescoring after a decision challenge", () => {
  const scoreField: Record<SpecialistRole, string> = {
    vc: "score",
    competitor: "threatScore",
    customer: "adoptionScore",
    engineer: "feasibilityScore",
  };

  function minimalAssessment(role: SpecialistRole, score: number, positionLabel: string): string {
    const fields: Record<string, unknown> = { [scoreField[role]]: score, challengeAnswer: `${role} answers the question.` };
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
    const fields: Record<string, unknown> = { [scoreField[role]]: score, challengeAnswer: `${role} answers the question.` };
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

  function redTeamChallenge(): string {
    return JSON.stringify({
      summary: "Each specialist decision is challenged with a concrete counter-case.",
      rationale: "x",
      assumptions: [],
      risks: ["A confident score can hide an untested assumption."],
      positionLabel: "challenge",
      fields: {
        targetedRoles: [...SPECIALIST_ROLES],
        questions: SPECIALIST_ROLES.map((role) => `What would make the ${role} decision hold?`),
        challengeStatus: SPECIALIST_ROLES.map(() => "substantive"),
        challengeTarget: [...SPECIALIST_ROLES],
      },
    });
  }

  function runWithChallenge(): DebateRun {
    let run = createRun(brief("Clinic intake copilot"));
    run = finish(run, "vc", minimalAssessment("vc", 50, "MAYBE"));
    run = finish(run, "customer", minimalAssessment("customer", 60, "warm"));
    run = finish(run, "competitor", minimalAssessment("competitor", 70, "COPYABLE_FEATURE"));
    run = finish(run, "engineer", minimalAssessment("engineer", 80, "buildable"));
    run = finish(run, "red_team", redTeamChallenge());
    return run;
  }

  it("imposes no code ceiling: a challenged specialist may rescore in either direction with a reason", () => {
    const run = runWithChallenge();
    const started = beginTurn(run, "customer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const raised = completeTurn(
      started.value,
      rebuttal("customer", 90, "warm", true, "The founder's paid invoices answer the challenge, so adoption is stronger."),
    );
    expect(raised.ok, raised.ok ? "" : raised.error.message).toBe(true);
    const lowered = completeTurn(
      started.value,
      rebuttal("customer", 10, "warm", true, "The challenge showed nobody has paid, so adoption is weaker."),
    );
    expect(lowered.ok, lowered.ok ? "" : lowered.error.message).toBe(true);
  });

  it("requires every rebuttal to answer its Red Team question in fields.challengeAnswer", () => {
    const run = runWithChallenge();
    for (const role of ["vc", "customer", "competitor", "engineer"] as const) {
      const started = beginTurn(run, role);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      for (const answer of [undefined, "", "unavailable"]) {
        const raw = JSON.parse(rebuttal(role, 50, role === "vc" ? "MAYBE" : role === "competitor" ? "COPYABLE_FEATURE" : "warm", true, "The challenge changed the score."));
        if (answer === undefined) delete raw.fields.challengeAnswer;
        else raw.fields.challengeAnswer = answer;
        const result = completeTurn(started.value, JSON.stringify(raw));
        expect(result.ok, `${role} ${String(answer)}`).toBe(false);
        if (!result.ok) expect(result.error.message).toContain("fields.challengeAnswer");
      }
    }
  });

  it("rejects a score change without a reason and accepts a held score that states why", () => {
    const run = runWithChallenge();
    const started = beginTurn(run, "engineer");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const unexplained = JSON.parse(rebuttal("engineer", 60, "buildable", true, "placeholder"));
    delete unexplained.changeReason;
    const rejected = completeTurn(started.value, JSON.stringify(unexplained));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toMatch(/explain why the recommendation changed or held/i);
    const held = completeTurn(
      started.value,
      rebuttal("engineer", 80, "buildable", false, "The named dependency already has a working connector."),
    );
    expect(held.ok, held.ok ? "" : held.error.message).toBe(true);
  });
});
