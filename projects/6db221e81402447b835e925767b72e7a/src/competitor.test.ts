import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { validateBrief } from "./brief";
import { createRoleRegistry, parseContribution, SPECIALIST_ROLES } from "./contract";
import { addFounderInput, beginTurn, completeTurn, createRun, retryTurn, type DebateRun } from "./debate";
import { buildGenerationPrompt, type ModelClient } from "./provider";
import { handleDebateApi, storeRun } from "./server";
import { COMPETITOR_INSTRUCTIONS, registerCompetitorAgent, runCompetitorTurn } from "./competitor";


function answered(raw: string): string {
  const parsed = JSON.parse(raw) as { changed?: unknown; fields?: Record<string, unknown> };
  if (parsed.changed === undefined) return raw;
  return JSON.stringify({ ...parsed, fields: { challengeAnswer: "The challenge is answered from the brief.", ...parsed.fields } });
}

function newRun(idea = "Clinic intake copilot"): DebateRun {
  const brief = validateBrief({
    idea,
    problem: "Front desks lose hours to phone tag.",
    targetCustomer: "Independent clinic managers",
    solution: "An assistant that books from inbound calls.",
    businessModel: "Per-location monthly subscription",
    traction: "Two pilot clinics",
  });
  if (!brief.ok) throw new Error("fixture");
  return createRun(brief.value);
}

function registry() {
  const stored = createRoleRegistry();
  registerCompetitorAgent(stored);
  return stored;
}

function client(...replies: Array<string | Error>): ModelClient & { calls: number; last: string } {
  const state = { calls: 0, last: "" };
  return Object.assign(state, {
    async complete({ system, user }: { system: string; user: string }) {
      state.last = `${system}\n${user}`;
      const reply = replies[Math.min(state.calls, replies.length - 1)];
      state.calls += 1;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
}

function cardJson(
  stance: "NOT_A_THREAT" | "COPYABLE_FEATURE" | "REAL_WEDGE",
  threatScore: number,
  extra: Record<string, unknown> = {},
) {
  const feature =
    stance === "COPYABLE_FEATURE"
      ? "I would copy the booking feature and bundle it free."
      : "I would partner with the clinic channel they do not own.";
  return JSON.stringify({
    summary: `Stance ${stance} at ${threatScore}.`,
    rationale: "The attack follows from who already owns the clinic workflow.",
    assumptions: [
      { statement: "Scheduling incumbents already sit in this workflow.", grounding: "assumption" },
      { statement: "Two pilot clinics exist.", grounding: "founder_provided" },
      { statement: "Renewal rate is unknown.", grounding: "unknown" },
    ],
    risks: ["The incumbent can ship the same step inside software clinics already pay for."],
    positionLabel: stance,
    fields: {
      threatScore,
      stance,
      incumbent: "Scheduling incumbents",
      crushPlan: feature,
      weakMoat: "No proprietary clinic data and no workflow lock-in.",
      copyabilityRisk: "A larger vendor can recreate the core feature in a sprint.",
      distributionDisadvantage: "The incumbent already owns the clinic relationship.",
      dangerousMove: "Exclusive outcome data from clinics the incumbent cannot see.",
      founderQuestion: "The founder owns no workflow the incumbent cannot bundle.",
      verdict: "Without a captive clinic network, this is a feature, not a company.",
      ...((extra.fields as object) ?? {}),
    },
    changed: extra.changed,
    changeReason: extra.changeReason,
    decision: extra.decision,
  });
}

async function advance(result: ReturnType<typeof runCompetitorTurn>): Promise<DebateRun> {
  const done = await result;
  expect(done.ok).toBe(true);
  return done.value;
}

function fill(run: DebateRun, role: (typeof SPECIALIST_ROLES)[number]): DebateRun {
  const started = beginTurn(run, role);
  if (!started.ok) throw new Error("fixture");
  const raw =
    role === "competitor"
      ? cardJson("COPYABLE_FEATURE", 2)
      : JSON.stringify({
          summary: `${role} view`,
          rationale: "Reasoned from the brief.",
          assumptions: [],
          risks: ["risk"],
          positionLabel: role === "vc" ? "MAYBE" : "skeptical",
          fields:
            role === "vc"
              ? {
                  score: 40,
                  investmentPosition: "MAYBE",
                  strongestInvestmentCase: "Missed calls leak revenue.",
                  biggestFundabilityRisk: "Vendors can bundle it.",
                  marketSizeConcern: "Independent clinics may be too narrow.",
                  first100Users: "The founder's clinics.",
                  defensibilityConcern: "A clinic suite can copy the workflow.",
                  killShotQuestion: "Who renews?",
                  oneLineVerdict: "A feature until it owns the schedule.",
                }
              : {},
          changed: started.value.lock?.stage === "rebuttal" ? false : undefined,
          changeReason: started.value.lock?.stage === "rebuttal" ? "Holds." : undefined,
        });
  const done = completeTurn(started.value, answered(raw));
  if (!done.ok) throw new Error(done.error.message);
  return done.value;
}

function toRebuttals(run: DebateRun): DebateRun {
  let next = run;
  for (const role of SPECIALIST_ROLES) {
    if (role !== "competitor") next = fill(next, role);
  }
  const challenge = beginTurn(next, "red_team");
  if (!challenge.ok) throw new Error("fixture");
  const done = completeTurn(
    challenge.value,
    JSON.stringify({
      summary: "The incumbent already booked these calls.",
      rationale: "Existing scheduling software already owns the front desk.",
      assumptions: [],
      risks: ["bundle"],
      positionLabel: "challenge",
      fields: {
        targetedRoles: ["competitor"],
        questions: ["Why would clinics leave software they already pay for?"],
      },
    }),
  );
  if (!done.ok) throw new Error(done.error.message);
  return done.value;
}

describe("Competitor role registration", () => {
  it("registers incumbent instructions and refuses a Chair verdict", () => {
    const stored = registry();
    expect(stored.instructions("competitor")).toBe(COMPETITOR_INSTRUCTIONS);
    expect(COMPETITOR_INSTRUCTIONS).toContain("not evaluating VC Gauntlet");
    const checklist = COMPETITOR_INSTRUCTIONS.slice(COMPETITOR_INSTRUCTIONS.indexOf("PRE-SUBMIT CHECKLIST"));
    expect(COMPETITOR_INSTRUCTIONS.indexOf("PRE-SUBMIT CHECKLIST")).toBeGreaterThan(
      COMPETITOR_INSTRUCTIONS.indexOf("You never return a final committee verdict."),
    );
    expect(checklist).toContain("whole number from 0 through 10");
    expect(checklist).toContain("character-for-character");
    expect(checklist).toContain("Write founderQuestion as a declarative statement");
    expect(checklist).toContain("exact name");
    expect(checklist).toContain("word feature");
    expect(checklist).toContain("Chair decision");
    expect(checklist).toContain("citations");
    expect(checklist).toContain("sources");
    expect(checklist).toContain('"stance": "COPYABLE_FEATURE"');
    expect(checklist).toContain("NOT_A_THREAT");
    expect(checklist).toContain("REAL_WEDGE");
    const prompt = buildGenerationPrompt(newRun(), "competitor", "assessment", stored);
    expect(prompt.ok).toBe(true);
    if (prompt.ok) {
      expect(prompt.system).toContain("NOT_A_THREAT, COPYABLE_FEATURE, or REAL_WEDGE");
      expect(prompt.system).toContain("PRE-SUBMIT CHECKLIST");
      expect(prompt.system).toContain('"stance": "COPYABLE_FEATURE"');
      expect(prompt.system).not.toContain("decision.verdict");
    }
  });

  it("has no role instructions unless registered", async () => {
    const result = await runCompetitorTurn(newRun(), client(cardJson("NOT_A_THREAT", 1)), createRoleRegistry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("role_not_configured");
  });
});

describe("Competitor opening", () => {
  for (const [stance, score] of [
    ["NOT_A_THREAT", 1],
    ["COPYABLE_FEATURE", 3],
    ["REAL_WEDGE", 8],
  ] as const) {
    it(`records a ${stance} assessment from the provider`, async () => {
      const model = client(cardJson(stance, score));
      const run = await advance(runCompetitorTurn(newRun(), model, registry()));
      const message = run.messages[0];
      expect(model.calls).toBe(1);
      expect(model.last).toContain("Clinic intake copilot");
      expect(message.speaker).toBe("competitor");
      expect(message.body).toContain(`COMPETITOR THREAT SCORE: ${score}/100`);
      expect(message.body).toContain("HOW I WOULD CRUSH IT:");
      expect(message.envelope?.competitor).toMatchObject({ threatScore: score, stance });
      expect(message.envelope?.competitor?.founderQuestion).toMatch(/\.$/);
      const supplied = [
        run.brief.idea,
        run.brief.problem,
        run.brief.targetCustomer,
        run.brief.solution,
        run.brief.businessModel,
        run.brief.traction,
        run.brief.founderEvidence,
      ]
        .join("\n")
        .toLowerCase();
      expect(supplied).not.toContain("scheduling incumbents");
      expect(
        message.envelope?.assumptions.some(
          (claim) =>
            claim.grounding === "assumption" && claim.statement.includes("Scheduling incumbents"),
        ),
      ).toBe(true);
      expect(message.envelope?.decision).toBeNull();
      expect(message.envelope?.assumptions.map((claim) => claim.grounding)).toEqual([
        "assumption",
        "founder_provided",
        "unknown",
      ]);
    });
  }

  it("rejects bad scores, Chair labels, missing attacks, and citations", () => {
    for (const raw of [
      cardJson("COPYABLE_FEATURE", 101),
      cardJson("COPYABLE_FEATURE", 2.5),
      cardJson("COPYABLE_FEATURE", 3).replace(
        '"positionLabel":"COPYABLE_FEATURE"',
        '"positionLabel":"pivot"',
      ),
      cardJson("COPYABLE_FEATURE", 3).replace('"summary"', '"citations":["x"],"summary"'),
      cardJson("COPYABLE_FEATURE", 3, { decision: { verdict: "pass" } }),
      "not json",
    ]) {
      expect(parseContribution("competitor", "assessment", raw).ok).toBe(false);
    }
  });

  it("accepts an unknown claim that uses the incumbent's exact name", async () => {
    const raw = cardJson("NOT_A_THREAT", 1).replace(
      '"assumptions":[{"statement":"Scheduling incumbents already sit in this workflow.","grounding":"assumption"},{"statement":"Two pilot clinics exist.","grounding":"founder_provided"},{"statement":"Renewal rate is unknown.","grounding":"unknown"}]',
      '"assumptions":[{"statement":"Scheduling incumbents may already own this workflow.","grounding":"unknown"}]',
    );
    const run = await advance(runCompetitorTurn(newRun(), client(raw), registry()));
    expect(run.messages[0].envelope?.competitor?.incumbent).toBe("Scheduling incumbents");
    expect(run.messages[0].envelope?.assumptions).toEqual([
      {
        statement: "Scheduling incumbents may already own this workflow.",
        grounding: "unknown",
      },
    ]);
  });

  it("still accepts integer threat scores at both bounds", () => {
    for (const score of [0, 10]) {
      const parsed = parseContribution("competitor", "assessment", cardJson("NOT_A_THREAT", score));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.competitor?.threatScore).toBe(score);
    }
  });

  it("rejects an unnamed incumbent that is not labeled as an assumption", async () => {
    const raw = cardJson("NOT_A_THREAT", 1).replace(
      '"assumptions":[{"statement":"Scheduling incumbents already sit in this workflow.","grounding":"assumption"},{"statement":"Two pilot clinics exist.","grounding":"founder_provided"},{"statement":"Renewal rate is unknown.","grounding":"unknown"}]',
      '"assumptions":[{"statement":"Two pilot clinics exist.","grounding":"founder_provided"}]',
    );
    const result = await runCompetitorTurn(newRun(), client(raw), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("assumption");
    expect(result.value.messages).toHaveLength(0);
  });

  it("rejects an assumption that does not name the incumbent", async () => {
    const raw = cardJson("NOT_A_THREAT", 1).replace(
      "Scheduling incumbents already sit in this workflow.",
      "Some vendor already sits in this workflow.",
    );
    const result = await runCompetitorTurn(newRun(), client(raw), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("named in an assumption");
    expect(result.value.messages).toHaveLength(0);
  });
});

describe("Competitor rebuttal", () => {
  it("quotes the challenge, flags a change, and preserves the opening", async () => {
    let run = newRun();
    run = await advance(runCompetitorTurn(run, client(cardJson("COPYABLE_FEATURE", 3)), registry()));
    run = toRebuttals(run);
    expect(run.phase).toBe("rebuttals");
    const rebuttal = cardJson("REAL_WEDGE", 8, {
      changed: true,
      changeReason: "The challenge showed the incumbent does not own this channel.",
      fields: { challengeAnswer: "The challenge is answered from the brief.", challengeReference: "clinics leave software they already pay for" },
    });
    const model = client(rebuttal);
    run = await advance(runCompetitorTurn(run, model, registry()));
    expect(model.last).toContain("The incumbent already booked these calls.");
    const messages = run.messages.filter((message) => message.speaker === "competitor");
    expect(messages.map((message) => message.stage)).toEqual(["assessment", "rebuttal"]);
    expect(messages[0].envelope?.competitor).toMatchObject({
      threatScore: 3,
      stance: "COPYABLE_FEATURE",
    });
    expect(messages[1].envelope).toMatchObject({ changed: true });
    expect(messages[1].envelope?.competitor).toMatchObject({ threatScore: 8, stance: "REAL_WEDGE" });
  });

  it("accepts a challengeReference that paraphrases the Red Team challenge instead of quoting it verbatim", async () => {
    let run = newRun();
    run = await advance(runCompetitorTurn(run, client(cardJson("COPYABLE_FEATURE", 3)), registry()));
    run = toRebuttals(run);
    // The challenge asks "...clinics leave software they already pay for?"; this swaps one word
    // ("already" -> "currently") instead of quoting it verbatim.
    const rebuttal = cardJson("REAL_WEDGE", 8, {
      changed: true,
      changeReason: "The challenge showed the incumbent does not own this channel.",
      fields: { challengeAnswer: "The challenge is answered from the brief.", challengeReference: "clinics leave software they currently pay for" },
    });
    run = await advance(runCompetitorTurn(run, client(rebuttal), registry()));
    const messages = run.messages.filter((message) => message.speaker === "competitor");
    expect(messages.map((message) => message.stage)).toEqual(["assessment", "rebuttal"]);
  });

  it("rejects a rebuttal that skips the challenge or misreports the change", async () => {
    let run = newRun();
    run = await advance(runCompetitorTurn(run, client(cardJson("COPYABLE_FEATURE", 3)), registry()));
    run = toRebuttals(run);
    const bad = [
      cardJson("COPYABLE_FEATURE", 3, { changed: false, changeReason: "Holds." }),
      cardJson("COPYABLE_FEATURE", 3, {
        changed: false,
        changeReason: "Holds.",
        fields: { challengeAnswer: "The challenge is answered from the brief.", challengeReference: "something never said" },
      }),
      cardJson("REAL_WEDGE", 8, {
        changed: false,
        changeReason: "Holds.",
        fields: { challengeAnswer: "The challenge is answered from the brief.", challengeReference: "clinics leave software they already pay for" },
      }),
    ];
    for (const raw of bad) {
      const result = await runCompetitorTurn(run, client(raw), registry());
      expect(result.ok).toBe(false);
      expect(result.value.messages.filter((message) => message.stage === "rebuttal")).toHaveLength(0);
    }
  });
});

describe("Competitor founder response", () => {
  async function founderRun() {
    let run = newRun("Night-shift staffing board");
    run = await advance(runCompetitorTurn(run, client(cardJson("COPYABLE_FEATURE", 3)), registry()));
    run = toRebuttals(run);
    const rebuttal = cardJson("COPYABLE_FEATURE", 3, {
      changed: false,
      changeReason: "The challenge does not move the score.",
      fields: { challengeAnswer: "The challenge is answered from the brief.", challengeReference: "clinics leave software they already pay for" },
    });
    run = await advance(runCompetitorTurn(run, client(rebuttal), registry()));
    for (const role of SPECIALIST_ROLES) {
      if (role !== "competitor") run = fill(run, role);
    }
    expect(run.phase).toBe("founder");
    const added = addFounderInput(run, "We have an exclusive contract with the clinic network.");
    expect(added.ok).toBe(true);
    return added.value;
  }

  it("answers from the founder message without changing the recommendation", async () => {
    const run = await founderRun();
    const reply = JSON.stringify({
      summary: "An exclusive contract is founder-provided, not yet a moat I cannot copy.",
      rationale: "One contract does not stop me from bundling the feature for everyone else.",
      assumptions: [{ statement: "The contract terms are founder-provided.", grounding: "founder_provided" }],
      risks: ["The exclusive term may be short."],
      positionLabel: "COPYABLE_FEATURE",
      fields: { threatScore: 3 },
    });
    const model = client(reply);
    const next = await advance(runCompetitorTurn(run, model, registry()));
    expect(model.last).toContain("Night-shift staffing board");
    expect(model.last).toContain("exclusive contract with the clinic network");
    const last = next.messages[next.messages.length - 1];
    expect(last.stage).toBe("founder_response");
    expect(last.envelope?.positionLabel).toBe("COPYABLE_FEATURE");
    expect(next.messages.find((message) => message.stage === "assessment")?.envelope?.competitor?.threatScore).toBe(3);
  });

  it("rejects a founder response that changes the stance", async () => {
    const run = await founderRun();
    const reply = JSON.stringify({
      summary: "Now a real wedge.",
      rationale: "The contract persuades me.",
      assumptions: [],
      risks: ["term length"],
      positionLabel: "REAL_WEDGE",
      fields: { threatScore: 9 },
    });
    const result = await runCompetitorTurn(run, client(reply), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("cannot change");
  });
});

describe("Competitor failure recovery", () => {
  it("returns recoverable errors, records nothing, and retries cleanly", async () => {
    const cases: Array<[ModelClient | null, string]> = [
      [null, "missing_credentials"],
      [client(Object.assign(new Error("slow"), { code: "timeout" })), "timeout"],
      [client(new Error("boom")), "provider_failure"],
      [client("{ nope"), "invalid_response"],
    ];
    for (const [model, code] of cases) {
      const result = await runCompetitorTurn(newRun(), model, registry());
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe(code);
      expect(result.value.messages).toHaveLength(0);
      const retried = retryTurn(result.value);
      expect(retried.ok).toBe(true);
      const again = await runCompetitorTurn(retried.value, client(cardJson("COPYABLE_FEATURE", 2)), registry());
      expect(again.ok).toBe(true);
      expect(again.value.messages).toHaveLength(1);
    }
  });
});

function withCard(
  stance: "NOT_A_THREAT" | "COPYABLE_FEATURE" | "REAL_WEDGE",
  threatScore: number,
  patch: (payload: {
    positionLabel: string;
    fields: Record<string, unknown>;
  }) => void,
) {
  const payload = JSON.parse(cardJson(stance, threatScore)) as {
    positionLabel: string;
    fields: Record<string, unknown>;
  };
  patch(payload);
  return JSON.stringify(payload);
}

const savedKey = process.env.OPENAI_API_KEY;
afterEach(() => {
  process.env.OPENAI_API_KEY = savedKey;
  delete process.env.OPENAI_BASE_URL;
});

describe("Competitor hard-validation reasons", () => {
  const cases: Array<{ reason: string; raw: string; includes: string[] }> = [
    {
      reason: "competitor.threat_score.not_number",
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.fields.threatScore = "7";
      }),
      includes: ["threatScore", "number", '"7"'],
    },
    {
      reason: "competitor.threat_score.not_integer",
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.fields.threatScore = 7.5;
      }),
      includes: ["threatScore", "integer", "7.5"],
    },
    {
      reason: "competitor.threat_score.out_of_range",
      raw: cardJson("COPYABLE_FEATURE", 101),
      includes: ["threatScore", "0 to 100", "101"],
    },
    {
      reason: "competitor.stance.not_string",
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.fields.stance = 1;
      }),
      includes: ["stance", "string", "1"],
    },
    {
      reason: "competitor.stance.invalid",
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.fields.stance = "COPYABLE FEATURE";
        payload.positionLabel = "COPYABLE FEATURE";
      }),
      includes: ["stance", "COPYABLE FEATURE"],
    },
    {
      reason: "competitor.stance.mismatch",
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.positionLabel = "REAL_WEDGE";
      }),
      includes: ["stance", "positionLabel", "COPYABLE_FEATURE", "REAL_WEDGE"],
    },
    ...[
      ["incumbent", "competitor.incumbent.missing"],
      ["crushPlan", "competitor.crush_plan.missing"],
      ["weakMoat", "competitor.weak_moat.missing"],
      ["copyabilityRisk", "competitor.copyability_risk.missing"],
      ["distributionDisadvantage", "competitor.distribution_disadvantage.missing"],
      ["dangerousMove", "competitor.dangerous_move.missing"],
      ["founderQuestion", "competitor.founder_question.missing"],
      ["verdict", "competitor.verdict.missing"],
    ].map(([field, reason]) => ({
      reason,
      raw: withCard("COPYABLE_FEATURE", 3, (payload) => {
        payload.fields[field] = "   ";
      }),
      includes: [field, "missing or blank", '"   "'],
    })),
  ];

  it.each(cases)("$reason names the field and offending value", (item) => {
    const parsed = parseContribution("competitor", "assessment", item.raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe("invalid_response");
    expect(parsed.error.reason).toBe(item.reason);
    expect(parsed.error.message.startsWith(`${item.reason}:`)).toBe(true);
    for (const part of item.includes) expect(parsed.error.message).toContain(part);
  });

  it("accepts a declarative founderQuestion, since agents no longer ask questions", () => {
    const raw = withCard("COPYABLE_FEATURE", 3, (payload) => {
      payload.fields.founderQuestion = "The founder owns no workflow the incumbent cannot bundle.";
    });
    const parsed = parseContribution("competitor", "assessment", raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.competitor?.founderQuestion).toBe(
      "The founder owns no workflow the incumbent cannot bundle.",
    );
  });

  it("stores the exact threatScore reason on the run failure and API error", async () => {
    const raw = withCard("COPYABLE_FEATURE", 3, (payload) => {
      payload.fields.threatScore = 7.5;
    });
    const turn = await runCompetitorTurn(newRun(), client(raw), registry());
    expect(turn.ok).toBe(false);
    if (turn.ok) return;
    expect(turn.value.failure?.message).toBe(turn.error.message);
    expect(turn.value.failure?.message).toContain("competitor.threat_score.not_integer");
    expect(turn.value.messages).toHaveLength(0);

    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "https://example.test/v1";
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: raw } }] }), { status: 200 });
    try {
      let run = newRun();
      run = fill(run, "vc");
      run = fill(run, "customer");
      storeRun(run);
      const req = Object.assign(Readable.from([JSON.stringify({ runId: run.id })]), {
        url: "/api/debate/advance",
        method: "POST",
      });
      let text = "";
      const res = { statusCode: 200, setHeader() {}, end(value: string) { text = value; } };
      await handleDebateApi(req as never, res as never);
      const body = JSON.parse(text) as { error?: string; run?: { failure?: { message?: string } } };
      expect(res.statusCode).toBe(502);
      expect(body.error).toBe(turn.error.message);
      expect(body.run?.failure?.message).toBe(turn.error.message);
      expect(body.error).toContain("threatScore");
      expect(body.error).toContain("integer");
      expect(body.error).toContain("7.5");
    } finally {
      globalThis.fetch = original;
    }
  });
});
