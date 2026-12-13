import { describe, expect, it } from "vitest";
import { validateBrief, type IdeaBrief } from "./brief";
import {
  COMPETITOR_HIGH_THREAT_CUTOFF,
  createRoleRegistry,
  parseContribution,
  SPECIALIST_ROLES,
  type SpecialistRole,
} from "./contract";
import { beginTurn, completeTurn, createRun, retryTurn, type DebateRun } from "./debate";
import {
  RED_TEAM_INSTRUCTIONS,
  assessmentFromMessage,
  buildRedTeamPrompt,
  generateRedTeamReview,
  presentationOrderValid,
  registerRedTeamAgent,
  runRedTeamTurn,
  showsPayment,
  type AssessmentSource,
  type RedTeamRequest,
} from "./redTeam";
import type { ModelClient } from "./provider";

function brief(idea: string, founderEvidence = ""): IdeaBrief {
  const result = validateBrief({
    idea,
    problem: "The current workflow wastes skilled time.",
    targetCustomer: "Operators at independent clinics",
    solution: "Software that removes the repetitive step.",
    businessModel: "Seat-based monthly subscription",
    founderEvidence,
  });
  if (!result.ok) throw new Error("brief");
  return result.value;
}

function registry() {
  const stored = createRoleRegistry();
  registerRedTeamAgent(stored);
  return stored;
}

function source(id: string, role: SpecialistRole, text: string, positionLabel: string, score?: number): AssessmentSource {
  return { id, role, text, positionLabel, ...(score === undefined ? {} : { score }) };
}

function request(assessments: AssessmentSource[], idea = "Clinic intake copilot", founderDefense = ""): RedTeamRequest {
  return { brief: brief(idea), assessments, ...(founderDefense ? { founderDefense } : {}) };
}

function client(reply: string | ((user: string) => string) | Error): ModelClient & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async complete({ user }) {
      prompts.push(user);
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(user) : reply;
    },
  };
}

const clinicSources = [
  source("vc-1", "vc", "The total market is $50B so this is fundable.", "MAYBE", 72),
  source("cu-1", "customer", "Clinic managers said they would pay for this every month.", "warm", 40),
  source("co-1", "competitor", "This is a feature I can ship in a sprint.", "COPYABLE_FEATURE", 30),
  source("en-1", "engineer", "The core workflow is easy to build as a weekend project.", "buildable", 85),
];

const clinicSlots = {
  challengeStatus: ["substantive", "substantive", "substantive", "substantive"],
  challengeTarget: ["vc", "customer", "competitor", "engineer"],
  challengeSource: ["vc-1", "cu-1", "co-1", "en-1"],
  challengeDecision: [
    "The total market is $50B so this is fundable",
    "said they would pay for this every month",
    "This is a feature I can ship in a sprint",
    "easy to build as a weekend project",
  ],
  challengeCounterCase: [
    "Independent clinics buy software through their existing practice-management vendor, so the reachable buyers are a few thousand offices and the category total never converts into a fundable pipeline.",
    "Managers already absorb missed calls with a front-desk hire they cannot cut, so the subscription is an extra line item next to a sunk cost, and saying they would pay is not a purchase.",
    "Clinics that adopt it would route every intake through it, so a startup that owns the intake record could sell referrals and analytics the scheduling incumbent cannot see.",
    "Every clinic runs a different phone system and practice-management API, so the weekend build covers one stack and each new clinic needs a custom integration before it works.",
  ],
  challengeEvidence: ["assumption", "assumption", "assumption", "assumption"],
  challengeEvidenceNote: ["none", "none", "none", "none"],
  challengeQuestion: [
    "How many clinics can actually be reached outside the founder's network?",
    "Which manager has paid, rather than said they would pay?",
    "What stops the startup from owning the intake record the incumbent cannot see?",
    "How many distinct phone and practice-management stacks does the first build support?",
  ],
  challengeUnavailable: ["unavailable", "unavailable", "unavailable", "unavailable"],
};

function fields(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...structuredClone(clinicSlots),
    competitorAngle: "upside",
    biggestRiskTarget: "customer",
    biggestRiskDecision: "said they would pay for this every month",
    biggestRiskWhy: "Every other decision assumes a paying clinic, and the only support is stated intent.",
    missingAssessments: [],
    reviewComplete: true,
    ...extra,
  };
}

function payload(summary: string, values: Record<string, unknown>, assumptions?: unknown): string {
  return JSON.stringify({
    summary,
    rationale: "The model rationale is replaced by the required card.",
    assumptions: assumptions ?? [{ statement: "Unsupported agent claims remain assumptions.", grounding: "assumption" }],
    risks: ["A confident score can hide an untested assumption."],
    positionLabel: "challenge",
    fields: values,
  });
}

function clinicReply(edit: (values: Record<string, unknown>) => void = () => {}): string {
  const values = fields();
  edit(values);
  return payload("Each specialist decision rests on demand nobody has paid for yet.", values);
}

function slotEdit(key: keyof typeof clinicSlots, index: number, value: string) {
  return (values: Record<string, unknown>) => {
    (values[key] as string[])[index] = value;
  };
}

async function review(raw: string, assessments = clinicSources, defense = "") {
  return generateRedTeamReview(request(assessments, "Clinic intake copilot", defense), client(raw), registry());
}

async function rejection(raw: string, assessments = clinicSources, defense = ""): Promise<string> {
  const result = await review(raw, assessments, defense);
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.error.message;
}

describe("Red Team decision challenges", () => {
  it("registers instructions that challenge decisions, not reasoning, and forbid scores and verdicts", () => {
    expect(registry().instructions("red_team")).toBe(RED_TEAM_INSTRUCTIONS);
    expect(RED_TEAM_INSTRUCTIONS).toContain("challenge the decision each specialist actually made");
    expect(RED_TEAM_INSTRUCTIONS).toContain("Do not audit how the agent reasoned");
    expect(RED_TEAM_INSTRUCTIONS).toContain("higher threatScore is better for the founder");
    expect(RED_TEAM_INSTRUCTIONS).toContain(`threatScore is ${COMPETITOR_HIGH_THREAT_CUTOFF} or above`);
    expect(RED_TEAM_INSTRUCTIONS).toContain("said they would pay");
    expect(RED_TEAM_INSTRUCTIONS).toContain("Never propose a score");
    expect(RED_TEAM_INSTRUCTIONS).not.toMatch(/flaw|contradiction|deduction/i);
  });

  it("tells the model each slot's source, recorded decision, and the Competitor angle", () => {
    const prompt = buildRedTeamPrompt(request(clinicSources), registry());
    expect(prompt.ok).toBe(true);
    if (!prompt.ok) return;
    expect(prompt.user).toContain("Clinic intake copilot");
    expect(prompt.user).toContain('Slot 1: vc; source id: vc-1; conclusion to quote: "The total market is $50B so this is fundable."; position label: MAYBE; score 72/100');
    expect(prompt.user).toContain('Slot 2: customer; source id: cu-1; conclusion to quote: "Clinic managers said they would pay for this every month."; position label: warm; adoptionScore 40/100');
    expect(prompt.user).toContain('Slot 3: competitor; source id: co-1; conclusion to quote: "This is a feature I can ship in a sprint."; position label: COPYABLE_FEATURE; threatScore 30/100; competitorAngle must be "upside"');
    expect(prompt.user).toContain('Slot 4: engineer; source id: en-1; conclusion to quote: "The core workflow is easy to build as a weekend project."; position label: buildable; feasibilityScore 85/100');
    expect(prompt.system).not.toContain("VC assessments and rebuttals");
  });

  it("records one challenge per specialist with the quoted decision, code-filled score, counter-case, and question", async () => {
    const result = await review(clinicReply());
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.value.decision).toBeNull();
    expect(envelope.value.positionLabel).toBe("challenge");
    const stored = envelope.value.fields;
    expect(stored.challengeTarget).toEqual([...SPECIALIST_ROLES]);
    expect(stored.targetedRoles).toEqual([...SPECIALIST_ROLES]);
    expect(stored.sourceRefs).toEqual(["vc-1", "cu-1", "co-1", "en-1"]);
    expect(stored.challengeScoreField).toEqual(["score", "adoptionScore", "threatScore", "feasibilityScore"]);
    expect(stored.challengeScore).toEqual(["72/100", "40/100", "30/100", "85/100"]);
    expect(stored.questions).toEqual(clinicSlots.challengeQuestion);
    expect(stored.biggestRiskTarget).toBe("customer");
    expect(presentationOrderValid(result.presentation)).toBe(true);
    expect(result.presentation).toContain('Target Agent: Customer\nChallenged Decision: "said they would pay for this every month" (adoptionScore: 40/100)');
    expect(result.presentation).toContain("Angle: why the startup could actually hurt incumbents");
    expect(result.presentation).toContain("Question To Answer: Which manager has paid, rather than said they would pay?");
    expect(result.presentation).toContain("BIGGEST RISK:\nTarget Agent: Customer");
    expect(result.presentation).not.toMatch(/CONTRADICTION|WHO SHOULD REVISE|flaw/i);
  });

  it("fills each score from the recorded assessment and ignores a model-supplied score", async () => {
    const result = await review(clinicReply((values) => { values.challengeScore = ["10/100", "10/100", "10/100", "10/100"]; }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.raw).fields.challengeScore).toEqual(["72/100", "40/100", "30/100", "85/100"]);
  });

  it("requires four slots, in order, once each", async () => {
    expect(await rejection(clinicReply((values) => {
      for (const key of Object.keys(clinicSlots)) values[key] = (values[key] as string[]).slice(0, 3);
    }))).toContain("four decision-challenge slots");
    expect(await rejection(clinicReply(slotEdit("challengeTarget", 3, "vc")))).toContain("once each");
  });

  it("gives every supplied specialist a challenge rather than letting a slot be declined", async () => {
    const message = await rejection(clinicReply((values) => {
      for (const key of ["challengeStatus", "challengeSource", "challengeDecision", "challengeCounterCase", "challengeEvidence", "challengeEvidenceNote", "challengeQuestion"] as const) {
        (values[key] as string[])[3] = "unavailable";
      }
      (values.challengeUnavailable as string[])[3] = "Nothing to challenge.";
    }));
    expect(message).toContain("Every supplied specialist gets one decision challenge");
  });

  it("requires the decision to be quoted from that agent's own assessment", async () => {
    expect(await rejection(clinicReply(slotEdit("challengeDecision", 3, "The total market is $50B so this is fundable"))))
      .toContain("Engineer challengeDecision must quote that agent's decision");
    expect(await rejection(clinicReply(slotEdit("challengeSource", 3, "vc-1")))).toContain("outside the supplied assessments");
  });

  it("rejects a generic counter-case and a challenge that does not end with a question", async () => {
    expect(await rejection(clinicReply(slotEdit("challengeCounterCase", 0, "This could fail.")))).toContain("concrete counter-case");
    expect(await rejection(clinicReply(slotEdit("challengeQuestion", 1, "The manager must show a receipt."))))
      .toContain("must end with one question");
  });

  it("labels counter-case evidence with the contract groundings and guards supported evidence", async () => {
    expect(await rejection(clinicReply(slotEdit("challengeEvidence", 0, "anecdote")))).toContain("challengeEvidence must be");
    expect(await rejection(clinicReply(slotEdit("challengeEvidence", 2, "supported_evidence")))).toContain("needs an evidence note");
    const intent = clinicReply((values) => {
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The managers' survey answers.";
      (values.challengeCounterCase as string[])[1] = "Managers said they would pay, so the low adoption score ignores demand that already exists in the survey answers.";
    });
    expect(await rejection(intent)).toContain("stated intention to pay");
    const founderNote = await review(clinicReply((values) => {
      (values.challengeEvidence as string[])[1] = "founder_provided";
    }));
    expect(founderNote.ok).toBe(true);
  });
});

describe("Red Team never proposes a score", () => {
  it("rejects a proposed score in a counter-case, question, biggest risk, or summary", async () => {
    const counter = clinicReply(slotEdit("challengeCounterCase", 1,
      "Managers absorb missed calls with existing staff, so the adoptionScore should drop to 20 until someone pays."));
    const outOf = clinicReply(slotEdit("challengeQuestion", 3, "Why is this not 50/100 given the integrations?"));
    const risk = clinicReply((values) => { values.biggestRiskWhy = "The customer decision is the weakest; a fair score is 15 given stated intent only."; });
    const summary = payload("The VC score of 55 fits the evidence better than the opening.", fields());
    for (const raw of [counter, outOf, risk, summary]) {
      expect(await rejection(raw)).toContain("cannot propose a score");
    }
  });

  it("rejects replacement-score keys and a Chair verdict", async () => {
    const replacement = clinicReply((values) => { values.revisedScore = 20; });
    const verdict = clinicReply().replace('"positionLabel":"challenge"', '"positionLabel":"pass","decision":{"verdict":"pass"}');
    for (const raw of [replacement, verdict]) {
      const message = await rejection(raw);
      expect(message).toMatch(/verdict|replacement score/);
    }
  });

  it("lets the Red Team restate the challenged agent's own score and use ordinary counts", async () => {
    const result = await review(clinicReply((values) => {
      (values.challengeCounterCase as string[])[1] = "An adoptionScore of 40 still assumes paying managers, yet 3 out of 10 clinics surveyed already pay a receptionist for the same job.";
      (values.challengeQuestion as string[])[1] = "Why does a score of 40 hold when no manager has paid?";
    }));
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
  });
});

describe("Competitor challenge direction", () => {
  function competitorAt(score: number) {
    return clinicSources.map((item) => item.role === "competitor" ? { ...item, score } : item);
  }

  it(`challenges a threatScore below ${COMPETITOR_HIGH_THREAT_CUTOFF} on its upside`, async () => {
    const below = competitorAt(COMPETITOR_HIGH_THREAT_CUTOFF - 1);
    expect((await review(clinicReply((values) => { values.competitorAngle = "upside"; }), below)).ok).toBe(true);
    expect(await rejection(clinicReply((values) => { values.competitorAngle = "incumbent_response"; }), below))
      .toContain("why the startup could actually hurt incumbents");
  });

  it("challenges a threatScore of exactly 50 on how an incumbent copies or absorbs it", async () => {
    const exact = competitorAt(50);
    expect((await review(clinicReply((values) => { values.competitorAngle = "incumbent_response"; }), exact)).ok).toBe(true);
    expect(await rejection(clinicReply((values) => { values.competitorAngle = "upside"; }), exact))
      .toContain("how an incumbent copies, bundles, or absorbs it");
    const prompt = buildRedTeamPrompt(request(exact), registry());
    expect(prompt.ok && prompt.user).toContain('threatScore 50/100; competitorAngle must be "incumbent_response"');
  });

  it(`challenges a threatScore above ${COMPETITOR_HIGH_THREAT_CUTOFF} on incumbent response`, async () => {
    const above = competitorAt(COMPETITOR_HIGH_THREAT_CUTOFF + 1);
    const result = await review(clinicReply((values) => { values.competitorAngle = "incumbent_response"; }), above);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.presentation).toContain("Angle: how an incumbent copies, bundles, or absorbs it");
    expect(await rejection(clinicReply((values) => { values.competitorAngle = "upside"; }), above))
      .toContain("how an incumbent copies");
  });

  it("requires the angle to be stated", async () => {
    expect(await rejection(clinicReply((values) => { delete values.competitorAngle; }))).toContain("competitorAngle must be");
  });
});

describe("biggest-risk block", () => {
  it("names a supplied specialist, quotes its decision, and says why", async () => {
    expect(await rejection(clinicReply((values) => { values.biggestRiskTarget = "chair"; }))).toContain("supplied specialist");
    expect(await rejection(clinicReply((values) => { values.biggestRiskDecision = "an invented conclusion nobody wrote"; })))
      .toContain("biggestRiskDecision must quote the Customer's decision");
    expect(await rejection(clinicReply((values) => { values.biggestRiskWhy = "Weak."; }))).toContain("most wrong");
  });
});

describe("partial reviews", () => {
  const partial = clinicSources.filter((item) => item.role !== "engineer");

  function partialReply(edit: (values: Record<string, unknown>) => void = () => {}) {
    const values = fields({ missingAssessments: ["engineer"], reviewComplete: false });
    for (const key of ["challengeStatus", "challengeSource", "challengeDecision", "challengeCounterCase", "challengeEvidence", "challengeEvidenceNote", "challengeQuestion"] as const) {
      (values[key] as string[])[3] = "unavailable";
    }
    (values.challengeUnavailable as string[])[3] = "The Engineer assessment is missing.";
    edit(values);
    return payload("Engineer was not supplied, so this is not a complete committee review.", values);
  }

  it("keeps the missing role's slot unavailable and discloses the gap", async () => {
    const result = await review(partialReply(), partial);
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
    if (!result.ok) return;
    const stored = JSON.parse(result.raw);
    expect(stored.positionLabel).toBe("partial");
    expect(stored.fields.targetedRoles).toEqual(["vc", "customer", "competitor"]);
    expect(stored.fields.challengeScore[3]).toBe("unavailable");
    expect(result.presentation).toContain("Missing assessments: Engineer");
    expect(result.presentation).not.toContain("weekend project");
  });

  it("rejects an invented challenge for a missing assessment", async () => {
    const invented = clinicReply((values) => {
      values.missingAssessments = ["engineer"];
      values.reviewComplete = false;
    }).replace("Each specialist decision rests on demand nobody has paid for yet.", "Engineer was not supplied, so this is not a complete committee review.");
    expect(await rejection(invented, partial)).toContain("Engineer assessment is missing");
    expect(await rejection(partialReply((values) => { values.reviewComplete = true; }), partial)).toContain("Partial review");
  });
});

describe("fabrication guards", () => {
  it("rejects unsupported optimism, pessimism, simulation, copying, correlated proof, and stated intent as supported evidence", async () => {
    const cases: Array<[string, unknown, AssessmentSource[]]> = [
      ["market-size", { statement: "The market is $50B.", grounding: "supported_evidence", evidenceNote: "VC said so." }, clinicSources],
      ["refusal-to-pay", { statement: "Users will not pay.", grounding: "supported_evidence", evidenceNote: "Customer said so." },
        clinicSources.map((item) => item.role === "customer" ? { ...item, text: `${item.text} WILLINGNESS TO PAY: LOW.` } : item)],
      ["simulated", { statement: "Customers will not pay.", grounding: "supported_evidence", evidenceNote: "Simulated buyer." },
        clinicSources.map((item) => item.role === "customer" ? { ...item, text: `${item.text} As a simulated buyer I would hesitate.` } : item)],
      ["displacement", { statement: "There is no moat because incumbents will erase the product.", grounding: "supported_evidence", evidenceNote: "Competitor said it can be copied." }, clinicSources],
      ["stated intention", { statement: "Managers said they would pay monthly.", grounding: "supported_evidence", evidenceNote: "Customer assessment." }, clinicSources],
    ];
    for (const [expected, assumption, assessments] of cases) {
      const message = await rejection(payload("Each specialist decision rests on demand nobody has paid for yet.", fields(), [assumption]), assessments);
      expect(message).toContain(expected);
    }
    const shared = "Users will pay twenty dollars a month for this workflow.";
    const correlated = clinicSources.map((item) => item.role === "vc" || item.role === "customer" ? { ...item, text: `${item.text}\n${shared}` } : item);
    const message = await rejection(payload("Each specialist decision rests on demand nobody has paid for yet.", fields(), [
      { statement: "Both agents independently confirmed the price.", grounding: "supported_evidence", evidenceNote: "Same sentence." },
    ]), correlated);
    expect(message).toContain("independent confirmation");
  });

  it("rejects a counter-case that denies supplied founder defense, and accepts one that engages it", async () => {
    const defense = "Two clinics signed a paid contract at $400 per month.";
    const denied = clinicReply(slotEdit("challengeCounterCase", 1,
      "There is no evidence anybody paid, so the managers keep using the front desk and the subscription never starts."));
    expect(await rejection(denied, clinicSources, defense)).toContain("founder defense");
    const engaged = await review(clinicReply(slotEdit("challengeCounterCase", 1,
      "Two clinics signed a paid contract, but both are in the founder's network, so the wider manager base still stays on the front desk.")), clinicSources, defense);
    expect(engaged.ok, engaged.ok ? "" : engaged.error.message).toBe(true);
  });
});

describe("role coverage", () => {
  function permutations<T>(items: T[]): T[][] {
    return items.length === 0 ? [[]] : items.flatMap((item, index) =>
      permutations(items.filter((_, at) => at !== index)).map((tail) => [item, ...tail]));
  }

  it("challenges every specialist across all 24 assessment orderings", async () => {
    for (const ordered of permutations(clinicSources)) {
      const model = client(clinicReply());
      const result = await generateRedTeamReview(request(ordered), model, registry());
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(JSON.parse(result.raw).fields.targetedRoles).toEqual([...SPECIALIST_ROLES]);
      for (const [index, role] of SPECIALIST_ROLES.entries()) {
        const supplied = ordered.find((item) => item.role === role)!;
        expect(model.prompts[0]).toContain(`Slot ${index + 1}: ${role}; source id: ${supplied.id}`);
      }
    }
  });
});

describe("context isolation and recovery", () => {
  it("carries every specialist's primary score into its assessment source", () => {
    let run = createRun(brief("Clinic intake copilot"));
    for (const role of SPECIALIST_ROLES) run = record(run, role, `${role} weighs the submitted idea.`);
    const sources = run.messages.map(assessmentFromMessage);
    expect(sources.map((item) => item?.score)).toEqual([72, 40, 30, 85]);
  });

  it("grounds two briefs separately and passes founder defense without leakage", async () => {
    const prompts: string[] = [];
    const model: ModelClient = {
      async complete({ user }) {
        prompts.push(user);
        return clinicReply();
      },
    };
    const first = await generateRedTeamReview(request(clinicSources, "Clinic intake copilot", "Paid contracts from two clinics."), model, registry());
    const second = await generateRedTeamReview(request(clinicSources, "Pet pharmacy refill"), model, registry());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(prompts[0]).toContain("Clinic intake copilot");
    expect(prompts[0]).toContain("Paid contracts from two clinics.");
    expect(prompts[0]).not.toContain("Pet pharmacy refill");
    expect(prompts[1]).toContain("Pet pharmacy refill");
    expect(prompts[1]).not.toContain("Clinic intake copilot");
    expect(prompts[1]).not.toContain("Paid contracts from two clinics.");
  });

  it("records a full-committee turn and leaves specialist assessments intact", async () => {
    let run = createRun(brief("Clinic intake copilot", "Two clinics asked for a pilot."));
    for (const role of SPECIALIST_ROLES) run = record(run, role, clinicSources.find((item) => item.role === role)!.text);
    expect(run.phase).toBe("challenge");
    const before = run.messages.map((message) => message.id);
    const model = client((user) => {
      const id = (role: string) => user.match(new RegExp(`id: (\\S+) role: ${role}`))?.[1] ?? "";
      return clinicReply().replaceAll("vc-1", id("vc")).replaceAll("cu-1", id("customer")).replaceAll("co-1", id("competitor")).replaceAll("en-1", id("engineer"));
    });
    const done = await runRedTeamTurn(run, model, registry());
    expect(done.ok, done.ok ? "" : done.error.message).toBe(true);
    if (!done.ok) return;
    expect(done.value.phase).toBe("rebuttals");
    expect(done.value.messages.filter((message) => message.speaker === "red_team")).toHaveLength(1);
    expect(done.value.messages.filter((message) => message.stage === "assessment").map((message) => message.id)).toEqual(before);
    expect(model.prompts[0]).toContain("Two clinics asked for a pilot.");
    expect(done.value.messages.at(-1)?.envelope?.decision).toBeNull();
    const again = await runRedTeamTurn(done.value, model, registry());
    expect(again.ok).toBe(false);
    expect(again.value.messages.filter((message) => message.speaker === "red_team")).toHaveLength(1);
  });

  it("returns recoverable errors and records no sample critique", async () => {
    let run = createRun(brief("Clinic intake copilot"));
    for (const role of SPECIALIST_ROLES) run = record(run, role, `${role} weighs the submitted idea without a sourced demand claim.`);
    const before = run.messages.length;
    const cases: Array<[ModelClient | null, string]> = [
      [null, "missing_credentials"],
      [client(Object.assign(new Error("The AI provider timed out."), { code: "timeout" })), "timeout"],
      [client(Object.assign(new Error("The AI provider returned an error."), { code: "provider_failure" })), "provider_failure"],
      [client("not json"), "invalid_response"],
      [client(clinicReply().replace("vc-1", "missing-id")), "invalid_response"],
    ];
    for (const [model, code] of cases) {
      const result = await runRedTeamTurn(run, model, registry());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(code);
      expect(result.value.messages).toHaveLength(before);
      expect(JSON.stringify(result.value.messages)).not.toContain("RED TEAM SUMMARY:");
      const retried = retryTurn(result.value);
      expect(retried.ok).toBe(true);
      if (!retried.ok) return;
      run = retried.value;
    }
    const unregistered = await runRedTeamTurn(run, client(clinicReply()), createRoleRegistry());
    expect(unregistered.ok).toBe(false);
    if (!unregistered.ok) expect(unregistered.error.code).toBe("role_not_configured");
    expect(unregistered.value.messages).toHaveLength(before);
  });
});

const recordedScores: Record<SpecialistRole, number> = { vc: 72, customer: 40, competitor: 30, engineer: 85 };

function record(run: DebateRun, role: SpecialistRole, summary: string): DebateRun {
  const started = beginTurn(run, role);
  if (!started.ok) throw new Error(started.error.message);
  const roleFields = role === "vc"
    ? {
        score: recordedScores.vc,
        investmentPosition: "MAYBE",
        strongestInvestmentCase: "Missed calls are a measurable revenue leak.",
        biggestFundabilityRisk: "A category total is not a buyer list.",
        marketSizeConcern: "The clinic segment may not support venture scale.",
        first100Users: "Sell through the founder's clinic network.",
        defensibilityConcern: "Scheduling incumbents can copy call booking.",
        killShotQuestion: "Renewal after the pilot is unproven.",
        oneLineVerdict: "A feature until the buyer is named.",
      }
    : role === "competitor"
      ? {
          threatScore: recordedScores.competitor,
          stance: "COPYABLE_FEATURE",
          incumbent: "Scheduling incumbents",
          crushPlan: "Bundle the booking feature and make it free.",
          weakMoat: "No proprietary clinic data.",
          copyabilityRisk: "A vendor can recreate the feature in a sprint.",
          distributionDisadvantage: "The incumbent already owns the clinic relationship.",
          dangerousMove: "Exclusive clinic data the incumbent cannot see.",
          founderQuestion: "The founder must show what survives bundling.",
          verdict: "This is a feature, not a company.",
        }
      : role === "customer"
        ? { adoptionScore: recordedScores.customer }
        : { feasibilityScore: recordedScores.engineer };
  const done = completeTurn(
    started.value,
    JSON.stringify({
      summary,
      rationale: "Reasoned only from the submitted brief.",
      assumptions: [{ statement: "Demand beyond the brief is unproven.", grounding: "assumption" }],
      risks: ["The first channel may not repeat."],
      positionLabel: role === "vc" ? "MAYBE" : role === "competitor" ? "COPYABLE_FEATURE" : role === "customer" ? "warm" : "buildable",
      fields: roleFields,
    }),
  );
  if (!done.ok) throw new Error(done.error.message);
  return done.value;
}

describe("decision quotes for short position labels", () => {
  const shortVc = clinicSources.map((item) => item.role === "vc"
    ? { ...item, positionLabel: "PASS", conclusion: "PASS.", text: "PASS.\nThe reachable clinic market is too small for a venture fund." }
    : item);

  it("accepts the VC's exact short label, the label with its own score, or its conclusion", async () => {
    for (const quote of ["PASS", "pass", "PASS, 72/100", "PASS 72", "The reachable clinic market is too small for a venture fund"]) {
      const result = await review(clinicReply(slotEdit("challengeDecision", 0, quote)), shortVc);
      expect(result.ok, `${quote}: ${result.ok ? "" : result.error.message}`).toBe(true);
    }
    const risk = await review(clinicReply((values) => {
      values.biggestRiskTarget = "vc";
      values.biggestRiskDecision = "MAYBE";
    }));
    expect(risk.ok, risk.ok ? "" : risk.error.message).toBe(true);
  });

  it("offers a quotable conclusion of at least 8 characters, falling back to the label and score", () => {
    const prompt = buildRedTeamPrompt(request(shortVc), registry());
    expect(prompt.ok && prompt.user).toContain('Slot 1: vc; source id: vc-1; conclusion to quote: "PASS, 72/100"; position label: PASS');
  });

  it("rejects another label or a wrong score, and names the real quoting rule", async () => {
    for (const quote of ["MAYBE", "PASS, 40/100"]) {
      const message = await rejection(clinicReply(slotEdit("challengeDecision", 0, quote)), shortVc);
      expect(message).toContain("VC challengeDecision must quote that agent's decision");
      expect(message).toContain('exact position label "PASS"');
      expect(message).toContain("at least 8 characters");
    }
  });

  it("accepts a close paraphrase of 8+ characters and rejects text the agent never wrote", async () => {
    expect((await review(clinicReply(slotEdit("challengeDecision", 0, "The total market is $50 B, so this is fundable")))).ok).toBe(true);
    expect(await rejection(clinicReply(slotEdit("challengeDecision", 0, "The clinic buyer has a short sales cycle"))))
      .toContain("VC challengeDecision must quote");
  });
});

describe("unavailable slots stay empty", () => {
  const partial = clinicSources.filter((item) => item.role !== "engineer");

  it("rejects leftover text in a missing assessment's slot", async () => {
    for (const key of ["challengeSource", "challengeDecision", "challengeCounterCase", "challengeEvidence", "challengeEvidenceNote", "challengeQuestion"] as const) {
      const values = fields({ missingAssessments: ["engineer"], reviewComplete: false });
      for (const slotKey of ["challengeStatus", "challengeSource", "challengeDecision", "challengeCounterCase", "challengeEvidence", "challengeEvidenceNote", "challengeQuestion"] as const) {
        (values[slotKey] as string[])[3] = "unavailable";
      }
      (values.challengeUnavailable as string[])[3] = "The Engineer assessment is missing.";
      (values[key] as string[])[3] = key === "challengeSource" ? "en-1" : "Leftover text from an earlier engineer draft.";
      const raw = payload("Engineer was not supplied, so this is not a complete committee review.", values);
      expect(await rejection(raw, partial), key).toContain("unavailable slot cannot contain");
    }
  });
});

describe("payment guard wording", () => {
  it("treats a negation as governing payment only when it attaches to the payment verb", () => {
    expect(showsPayment("It is not hypothetical: they paid $249 last month.")).toBe(true);
    expect(showsPayment("No pilot was free; three clinics paid upfront.")).toBe(true);
    for (const value of ["Nobody has paid yet.", "No student has paid.", "They have not paid.", "The clinics haven't yet paid.", "Not paid.", "The invoice is unpaid."]) {
      expect(showsPayment(value), value).toBe(false);
    }
  });

  it("accepts a stated intent backed by an actual payment and ignores 'would paying'", async () => {
    const backed = await review(clinicReply((values) => {
      (values.challengeCounterCase as string[])[1] = "Managers said they would pay, and it is not hypothetical: they paid for a rival booking tool that they now want to replace.";
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The founder supplied the rival tool invoice.";
    }));
    expect(backed.ok, backed.ok ? "" : backed.error.message).toBe(true);
    const gerund = await review(clinicReply((values) => {
      (values.challengeCounterCase as string[])[1] = "Front desks that would paying attention to every call already book most visits, so missed calls are rarer than the decision assumes.";
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The founder shared one clinic's call log.";
    }));
    expect(gerund.ok, gerund.ok ? "" : gerund.error.message).toBe(true);
    const intentOnly = await rejection(clinicReply((values) => {
      (values.challengeCounterCase as string[])[1] = "Managers said they would pay, so demand is settled and the real risk is churn after the first quarter of use.";
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The survey answers; no manager has paid.";
    }));
    expect(intentOnly).toMatch(/intention to pay/i);
  });
});

describe("score proposals outside the challenge text", () => {
  it("rejects a new number in assumptions, risks, or an evidence note", async () => {
    const inAssumption = payload("Each specialist decision rests on demand nobody has paid for yet.", fields(),
      [{ statement: "The customer score should be 25.", grounding: "assumption" }]);
    const inRisk = JSON.stringify({ ...JSON.parse(clinicReply()), risks: ["A fair adoptionScore is 25."] });
    const inNote = clinicReply((values) => {
      (values.challengeEvidence as string[])[0] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[0] = "Founder deck; a realistic score is 35/100.";
    });
    for (const [name, raw] of Object.entries({ inAssumption, inRisk, inNote })) {
      const result = await review(raw);
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.error.message, name).toContain("cannot propose a score");
    }
  });

  it("allows quoting another specialist's real recorded score", async () => {
    const result = await review(clinicReply((values) => {
      (values.challengeCounterCase as string[])[1] = "The VC already sits at a score of 72 on market size alone, while managers keep absorbing missed calls with existing front-desk staff.";
    }));
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
  });
});

describe("one-sentence summary", () => {
  it("does not count decimal points as sentence ends", async () => {
    const result = await review(payload("Students said they would pay $4.99 a month, but none has paid.", fields()));
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
    expect(await rejection(payload("Students said they would pay $4.99. None has paid.", fields()))).toContain("one sentence");
  });
});

describe("payment negations with words in between", () => {
  for (const sentence of [
    "None of the clinics has paid.",
    "None of them have paid.",
    "Not a single clinic has paid.",
    "Zero clinics have paid.",
    "They never actually paid.",
    "Not one manager paid.",
  ]) {
    it(`reads "${sentence}" as no payment`, async () => {
      expect(showsPayment(sentence)).toBe(false);
      const message = await rejection(clinicReply((values) => {
        (values.challengeCounterCase as string[])[1] = "Managers said they would pay, so demand is settled and the real risk is churn after the first quarter of use.";
        (values.challengeEvidence as string[])[1] = "supported_evidence";
        (values.challengeEvidenceNote as string[])[1] = `The survey answers. ${sentence}`;
      }));
      expect(message).toMatch(/intention to pay/i);
    });
  }

  it("still reads punctuation-separated or affirmative payment as payment", () => {
    for (const sentence of [
      "It is not hypothetical: they paid $249.",
      "Not hypothetical — three clinics paid upfront.",
      "No pilot was free; three clinics paid.",
      "Zero churn, and two clinics paid in advance.",
    ]) {
      expect(showsPayment(sentence), sentence).toBe(true);
    }
  });
});

describe("score proposal errors name the field and number", () => {
  it("names a slot field with its role", async () => {
    const message = await rejection(clinicReply(slotEdit("challengeCounterCase", 1,
      "Managers absorb missed calls with existing staff, so the adoptionScore should drop to 20 until someone pays.")));
    expect(message).toContain("challengeCounterCase[1] (Customer)");
    expect(message).toContain("adoptionScore should drop to 20");
    expect(message).toContain("20 is not a recorded specialist score");
  });

  it("names the summary, a risk, an assumption, an evidence note, and the biggest risk", async () => {
    const cases: Array<[string, string, string]> = [
      ["summary", payload("The VC score of 55 fits the evidence better than the opening.", fields()), "55"],
      ["risks[0]", JSON.stringify({ ...JSON.parse(clinicReply()), risks: ["A fair adoptionScore is 25."] }), "25"],
      ["assumptions[0].statement", payload("Each specialist decision rests on demand nobody has paid for yet.", fields(),
        [{ statement: "The customer score should be 26.", grounding: "assumption" }]), "26"],
      ["challengeEvidenceNote[0] (VC)", clinicReply((values) => {
        (values.challengeEvidence as string[])[0] = "supported_evidence";
        (values.challengeEvidenceNote as string[])[0] = "Founder deck; a realistic score is 35/100.";
      }), "35"],
      ["biggestRiskWhy", clinicReply((values) => { values.biggestRiskWhy = "The customer decision is the weakest; a fair score is 15 given stated intent only."; }), "15"],
    ];
    for (const [field, raw, number] of cases) {
      const message = await rejection(raw);
      expect(message, field).toContain(`cannot propose a score: ${field} says`);
      expect(message, field).toContain(`${number} is not a recorded specialist score`);
    }
  });
});

describe("one-sentence summary abbreviations", () => {
  it("ignores U.S., e.g., and i.e. but still rejects two sentences", async () => {
    for (const summary of [
      "Clinics in the U.S. said they would pay, but none has paid.",
      "Each decision rests on stated intent, e.g., survey answers, not payment.",
      "The buyer is the operations lead, i.e. the person who absorbs audit week.",
      "Every decision assumes demand that has not been shown in the U.S.",
    ]) {
      const result = await review(payload(summary, fields()));
      expect(result.ok, `${summary}: ${result.ok ? "" : result.error.message}`).toBe(true);
    }
    expect(await rejection(payload("Clinics in the U.S. said they would pay. None has paid.", fields()))).toContain("one sentence");
  });
});
