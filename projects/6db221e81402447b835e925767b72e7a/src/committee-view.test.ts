import { describe, expect, it } from "vitest";
import type { RoleEnvelope } from "./contract";
import type { DebateRun } from "./debate";
import { demoRun, demoRunWithoutOptionalScores, ignoreStaleUpdate, toCommitteeView } from "./committee-view";

function envelope(role: RoleEnvelope["role"], stage: RoleEnvelope["stage"], fields: RoleEnvelope["fields"], extra: Partial<RoleEnvelope> = {}): RoleEnvelope {
  return {
    schemaVersion: 1,
    role,
    stage,
    summary: extra.summary ?? `${role} ${stage}`,
    rationale: extra.rationale ?? `${role} reasoning`,
    assumptions: extra.assumptions ?? [],
    risks: extra.risks ?? [],
    positionLabel: extra.positionLabel ?? "OPEN",
    changed: extra.changed ?? null,
    changeReason: extra.changeReason ?? null,
    fields,
    decision: extra.decision ?? null,
    vc: null,
    competitor: null,
  };
}

function run(partial: Partial<DebateRun> & Pick<DebateRun, "messages" | "phase">): DebateRun {
  return {
    id: "run-1",
    brief: {
      idea: "Fresh clinic scheduling idea",
      problem: "Clinics lose patients to phone tag",
      targetCustomer: "Clinic managers",
      solution: "A scheduling assistant",
      businessModel: "Monthly subscription",
      traction: "",
      founderEvidence: "",
    },
    lock: null,
    failure: null,
    verdictRequested: false,
    ...partial,
  };
}

describe("committee view adapter", () => {
  it("maps a completed demo run without inventing missing sections", () => {
    const view = toCommitteeView(demoRun);
    expect(view.verdict).toBe("PIVOT");
    expect(view.confidence).toBe(76);
    expect(view.specialists).toHaveLength(4);
    expect(view.stats[0].value).toBe(String(demoRun.messages.filter((message) => message.envelope).length));
    expect(view.network.edges).toHaveLength(4);
    expect(view.challenges.map((challenge) => challenge.decision)).toEqual([
      "Real pain, but the buyer is too broad for a venture check.",
      "Operators would pay if this removes the audit scramble.",
      "An EHR vendor ships this checklist in a sprint.",
      "The integration path is feasible with a narrow first connector.",
    ]);
    expect(view.decisionCards.some((card) => card.title === "Recommended pivot")).toBe(true);
  });

  it("exposes every recorded rebuttal independently of which slots were challenged", () => {
    const engineer = { ...demoRun.messages.find((message) => message.speaker === "engineer")!,
      id: "engineer-rebuttal", stage: "rebuttal" as const,
      body: "The connector estimate now includes normalization.",
      envelope: envelope("engineer", "rebuttal", { feasibilityScore: 7 }, {
        summary: "The connector estimate now includes normalization.", positionLabel: "FEASIBLE",
        changed: true, changeReason: "The connector requires a production data test.",
      }),
    };
    const withoutExistingRebuttal = demoRun.messages
      .filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"))
      .map((message) => message.speaker === "red_team" ? { ...message, envelope: { ...message.envelope!, fields: {
        ...message.envelope!.fields, challengeStatus: ["substantive", "substantive", "substantive", "unavailable"],
      } } } : message);
    const view = toCommitteeView({ ...demoRun, messages: [...withoutExistingRebuttal, engineer] });
    expect(view.challenges.map((challenge) => challenge.target.id)).toEqual(["vc", "customer", "competitor"]);
    expect(view.rebuttals.map((reply) => reply.agent.id)).toEqual(["vc", "customer", "competitor", "engineer"]);
    expect(view.rebuttals.find((reply) => reply.agent.id === "engineer")).toMatchObject({
      targeted: false, pending: false, response: "The connector estimate now includes normalization.",
    });
    expect(toCommitteeView(demoRun).rebuttals.find((reply) => reply.agent.id === "engineer")).toMatchObject({
      pending: false, targeted: true, response: "The connector scope still holds at a narrow first integration.",
    });
  });

  it("draws a sparse challenge edge to its actual specialist node", () => {
    const copy = structuredClone(demoRun);
    const red = copy.messages.find((message) => message.speaker === "red_team")!;
    red.envelope!.fields.challengeTarget = ["engineer"];
    red.envelope!.fields.challengeStatus = ["substantive"];
    const view = toCommitteeView(copy);
    const engineer = view.network.nodes.find((node) => node.id === "engineer")!;
    expect(view.network.edges[0].target).toBe("engineer");
    expect(view.network.edges[0].path).toContain(`${engineer.x} 118`);
  });

  it("never shows a VC or Competitor enum label where a written take belongs", () => {
    const view = toCommitteeView({
      ...demoRun,
      messages: demoRun.messages.map((message) => {
        if (message.speaker === "vc" && message.stage === "assessment") {
          return { ...message, envelope: { ...message.envelope!, fields: { ...message.envelope!.fields, oneLineVerdict: "MAYBE" } } };
        }
        if (message.speaker === "competitor" && message.stage === "assessment") {
          return { ...message, envelope: { ...message.envelope!, fields: { ...message.envelope!.fields, verdict: "NOT_A_THREAT" } } };
        }
        return message;
      }),
    });
    const vc = view.specialists.find((agent) => agent.id === "vc")!;
    const competitor = view.specialists.find((agent) => agent.id === "competitor")!;
    expect(vc.positionSentence).toBe("The pain is real, but the buyer and the wedge are still too broad for a venture check.");
    expect(competitor.positionSentence).toBe("An EHR suite can ship a shallow checklist unless the evidence workflow is hard to copy.");
    // VC and Competitor keep an enum in positionLabel; neither may render as the take.
    for (const agent of [vc, competitor]) {
      expect(agent.positionSentence).not.toBe(agent.initialPosition);
      expect(agent.positionSentence).not.toMatch(/^[A-Z_]+$/);
    }
  });

  it("degrades optional specialist scores to positions", () => {
    const view = toCommitteeView(demoRunWithoutOptionalScores);
    const customer = view.specialists.find((agent) => agent.id === "customer");
    const engineer = view.specialists.find((agent) => agent.id === "engineer");
    expect(customer?.initialScore).toBeNull();
    expect(engineer?.finalScore).toBeNull();
    expect(customer?.initialPosition).toBe("Operators would trial this beside a scheduled audit.");
    expect(customer?.movement).toBe("changed");
    expect(view.network.edges.find((edge) => edge.target === "customer")?.label).toBe("changed");
  });

  it("renders a partial run without a Chair decision", () => {
    const view = toCommitteeView(run({
      phase: "assessments",
      messages: [{
        id: "vc-1",
        speaker: "vc",
        stage: "assessment",
        body: "Opening",
        createdAt: "2026-10-10T21:00:00.000Z",
        envelope: envelope("vc", "assessment", { score: 64, report: "This idea's distribution is unproven." }, { positionLabel: "MAYBE", rationale: "Fallback reasoning" }),
      }],
    }));
    expect(view.verdict).toBeNull();
    expect(view.confidence).toBeNull();
    expect(view.radar).toBeNull();
    expect(view.killRisks).toBeNull();
    expect(view.agents.find((agent) => agent.id === "chair")?.status).toBe("queued");
    expect(view.agents.find((agent) => agent.id === "red_team")?.status).toBe("queued");
    expect(view.agents.find((agent) => agent.id === "vc")?.why?.report).toBe("This idea's distribution is unproven.");
    expect(view.specialists.find((agent) => agent.id === "vc")?.movement).toBe("pending");
    expect(view.network.edges).toHaveLength(0);
  });

  it("keeps challenge slot identity and skips unavailable slots", () => {
    const view = toCommitteeView(run({
      phase: "rebuttals",
      messages: [
        ...(["vc", "customer", "competitor", "engineer"] as const).map((role) => ({
          id: `${role}-open`,
          speaker: role,
          stage: "assessment" as const,
          body: role,
          createdAt: "2026-10-10T21:00:00.000Z",
          envelope: envelope(role, "assessment", role === "vc" ? { score: 50 } : {}, { positionLabel: "OPEN", summary: `${role} opening` }),
        })),
        {
          id: "red",
          speaker: "red_team",
          stage: "challenge",
          body: "review",
          createdAt: "2026-10-10T21:01:00.000Z",
          envelope: envelope("red_team", "challenge", {
            challengeStatus: ["substantive", "unavailable", "substantive"],
            challengeTarget: ["vc", "unavailable", "engineer"],
            challengeDecision: ["Shared summary must not be copied.", "unavailable", "The build plan skips the integration."],
            challengeCounterCase: ["Score assumes a buyer.", "unavailable", "No connector is named."],
          }, { summary: "One summary for the whole review" }),
        },
        {
          id: "vc-rebuttal",
          speaker: "vc",
          stage: "rebuttal",
          body: "reply",
          createdAt: "2026-10-10T21:02:00.000Z",
          envelope: envelope("vc", "rebuttal", { score: 42 }, { positionLabel: "PASS", summary: "The buyer is narrower.", changeReason: "The challenge named the missing buyer." }),
        },
      ],
    }));
    expect(view.challenges.map((challenge) => challenge.slot)).toEqual([0, 2]);
    expect(view.challenges.map((challenge) => challenge.decision)).toEqual([
      "Shared summary must not be copied.",
      "The build plan skips the integration.",
    ]);
    expect(view.challenges[0].response).toBe("The buyer is narrower.");
    expect(view.challenges[1].responsePending).toBe(true);
    expect(view.challenges[1].response).toBeNull();
    expect(view.network.edges.map((edge) => edge.label)).toEqual(["-8", "pending"]);
  });

  it("shows each challenged decision with its recorded score, question, answer, and the biggest risk", () => {
    const view = toCommitteeView(demoRun);
    expect(view.challengeSlots.map((slot) => slot.status)).toEqual(["substantive", "substantive", "substantive", "substantive"]);
    const customer = view.challengeSlots[1];
    expect(customer.target?.id).toBe("customer");
    expect(customer.decision).toBe("Operators would pay if this removes the audit scramble.");
    expect(customer.scoreLabel).toBe("adoptionScore 80/100");
    expect(customer.counterCase).toContain("sunk cost");
    expect(customer.evidence).toBe("assumption");
    expect(customer.question).toBe("Which clinic has paid, or committed budget, before an audit date was set?");
    expect(customer.answer).toBe("No clinic has paid yet; payment is plausible only when an audit date is already booked.");
    expect(view.biggestRisk?.target?.id).toBe("customer");
    expect(view.biggestRisk?.decision).toBe("Operators would pay if this removes the audit scramble.");
    expect(view.biggestRisk?.why).toContain("paying clinic");
  });

  it("keeps a slot for a missing assessment with its reason instead of dropping it", () => {
    const copy = structuredClone(demoRun);
    const fields = copy.messages.find((message) => message.speaker === "red_team")!.envelope!.fields;
    (fields.challengeStatus as string[])[3] = "unavailable";
    (fields.challengeUnavailable as string[])[3] = "The Engineer assessment is missing.";
    const view = toCommitteeView(copy);
    expect(view.challenges).toHaveLength(3);
    expect(view.challengeSlots[3].target?.id).toBe("engineer");
    expect(view.challengeSlots[3].decision).toBeNull();
    expect(view.challengeSlots[3].scoreLabel).toBeNull();
    expect(view.challengeSlots[3].reason).toBe("The Engineer assessment is missing.");
    expect(view.rebuttals.find((reply) => reply.agent.id === "engineer")?.targeted).toBe(false);
  });

  it("separates opening reasoning from the rebuttal reason", () => {
    const vc = toCommitteeView(demoRun).specialists.find((agent) => agent.id === "vc")!;
    expect(vc.openingReason).toBe("The pain is real, but the buyer and the wedge are still too broad for a venture check.");
    expect(vc.reason).toBe("The initial wedge is smaller than the headline market.");
  });

  it("exposes the Chair's narrative fields and rubric reasons as recorded", () => {
    const view = toCommitteeView(demoRun);
    expect(view.verdictDetail).toMatchObject({
      display: "PIVOT",
      verdict: "pivot",
      confidence: 76,
      pivotDirection: "Start with clinic compliance teams, not general practice operations.",
      doNotBuild: false,
    });
    expect(view.verdictDetail?.brutalSummary).toContain("unproven buyer");
    expect(view.verdictDetail?.nextSteps).toHaveLength(2);
    expect(view.verdictDetail?.killRisks).toHaveLength(3);
    expect(view.radar?.map((axis) => [axis.label, axis.value, axis.max, Boolean(axis.reason)])).toEqual([
      ["Demand", 7, 10, true],
      ["Buildability", 7, 10, true],
      ["Fundability", 5, 10, true],
      ["Defensibility", 4, 10, true],
    ]);
    expect(view.radar?.[0].reason).toContain("recurring, budgeted obligation");
  });

  it("does not invent a verdict detail before the Chair records one", () => {
    const view = toCommitteeView(run({ phase: "assessments", messages: [] }));
    expect(view.verdictDetail).toBeNull();
    expect(view.biggestRisk).toBeNull();
    expect(view.challengeSlots).toHaveLength(0);
  });

  it("falls back from a missing report and does not repeat that text as a point", () => {
    const view = toCommitteeView(run({
      phase: "challenge",
      messages: [{
        id: "vc-1",
        speaker: "vc",
        stage: "assessment",
        body: "Opening",
        createdAt: "2026-10-10T21:00:00.000Z",
        envelope: envelope("vc", "assessment", { strongestInvestmentCase: "Distribution is the open question." }, {
          rationale: "Distribution is the open question.",
          summary: "Distribution is the open question.",
          risks: ["No first-hundred path."],
          assumptions: [{ statement: "Clinics will switch tools.", grounding: "unknown" }],
        }),
      }],
    }));
    const why = view.agents.find((agent) => agent.id === "vc")?.why;
    expect(why?.report).toBe("Distribution is the open question.");
    expect(why?.points.some((point) => point.includes("Distribution is the open question."))).toBe(false);
    expect(why?.risk).toBe("No first-hundred path.");
    expect(why?.assumptions[0]).toEqual({ statement: "Clinics will switch tools.", grounding: "unknown", evidenceNote: null });
  });

  it("does not keep a previous run's report when the idea changes", () => {
    const first = toCommitteeView(demoRun);
    const second = toCommitteeView(run({
      id: "other-run",
      phase: "assessments",
      brief: { ...demoRun.brief, idea: "A completely different marketplace for field technicians" },
      messages: [{
        id: "other-vc",
        speaker: "vc",
        stage: "assessment",
        body: "Other",
        createdAt: "2026-10-10T22:00:00.000Z",
        envelope: envelope("vc", "assessment", { report: "Technician dispatch is a different report." }, { rationale: "Unused fallback" }),
      }],
    }));
    expect(second.idea).not.toBe(first.idea);
    expect(second.agents.find((agent) => agent.id === "vc")?.why?.report).toBe("Technician dispatch is a different report.");
    expect(JSON.stringify(second)).not.toContain("audit-ready evidence");
  });

  it("ignores stale or cross-run responses", () => {
    expect(ignoreStaleUpdate("run-a", 2, 1, "run-a")).toBe(true);
    expect(ignoreStaleUpdate("run-a", 2, 2, "run-b")).toBe(true);
    expect(ignoreStaleUpdate("run-a", 2, 2, "run-a")).toBe(false);
    expect(ignoreStaleUpdate(null, 2, 2, "run-a")).toBe(true);
  });

  it("marks the failed stage without filling a verdict", () => {
    const view = toCommitteeView(run({
      phase: "challenge",
      failure: { code: "missing_credentials", message: "Add the provider key.", phase: "challenge", role: "red_team" },
      messages: [],
    }));
    expect(view.stages.find((stage) => stage.label === "Red Team")?.state).toBe("failed");
    expect(view.verdict).toBeNull();
    expect(view.confidence).toBeNull();
    expect(view.agents.find((agent) => agent.id === "red_team")?.status).toBe("failed");
  });
});
