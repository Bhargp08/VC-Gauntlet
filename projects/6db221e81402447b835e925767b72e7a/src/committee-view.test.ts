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
    expect(view.network.edges).toHaveLength(3);
    expect(view.challenges.map((challenge) => challenge.claim)).toEqual([
      "A budgeted audit week is not a venture-scale buyer.",
      "Interest before an audit is not willingness to pay.",
      "A checklist bundle is not a durable wedge.",
    ]);
    expect(view.decisionCards.some((card) => card.title === "Recommended pivot")).toBe(true);
  });

  it("exposes every recorded rebuttal independently of historical three-role challenges", () => {
    const engineer = { ...demoRun.messages.find((message) => message.speaker === "engineer")!,
      id: "engineer-rebuttal", stage: "rebuttal" as const,
      body: "The connector estimate now includes normalization.",
      envelope: envelope("engineer", "rebuttal", { feasibilityScore: 7 }, {
        summary: "The connector estimate now includes normalization.", positionLabel: "FEASIBLE",
        changed: true, changeReason: "The connector requires a production data test.",
      }),
    };
    const withoutExistingRebuttal = demoRun.messages.filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"));
    const view = toCommitteeView({ ...demoRun, messages: [...withoutExistingRebuttal, engineer] });
    expect(view.challenges.map((challenge) => challenge.target.id)).toEqual(["vc", "customer", "competitor"]);
    expect(view.rebuttals.map((reply) => reply.agent.id)).toEqual(["vc", "customer", "competitor", "engineer"]);
    expect(view.rebuttals.find((reply) => reply.agent.id === "engineer")).toMatchObject({
      targeted: false, pending: false, response: "The connector estimate now includes normalization.",
    });
    expect(toCommitteeView(demoRun).rebuttals.find((reply) => reply.agent.id === "engineer")).toMatchObject({
      pending: false, targeted: false, response: "The connector scope still holds at a narrow first integration.",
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
            challengeClaim: ["Shared summary must not be copied.", "unavailable", "The build plan skips the integration."],
            challengeWhy: ["Score assumes a buyer.", "unavailable", "No connector is named."],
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
    expect(view.challenges.map((challenge) => challenge.claim)).toEqual([
      "Shared summary must not be copied.",
      "The build plan skips the integration.",
    ]);
    expect(view.challenges[0].response).toBe("The buyer is narrower.");
    expect(view.challenges[1].responsePending).toBe(true);
    expect(view.challenges[1].response).toBeNull();
    expect(view.network.edges.map((edge) => edge.label)).toEqual(["-8", "pending"]);
  });

  it("keeps declined slots and the named revision instead of dropping them", () => {
    const view = toCommitteeView(demoRun);
    expect(view.challenges).toHaveLength(3);
    expect(view.challengeSlots.map((slot) => slot.status)).toEqual(["substantive", "substantive", "substantive", "unavailable"]);
    expect(view.challengeSlots[3].target?.id).toBe("engineer");
    expect(view.challengeSlots[3].claim).toBeNull();
    expect(view.challengeSlots[3].reason).toContain("one named connector");
    expect(view.rebuttals.find((reply) => reply.agent.id === "engineer")?.targeted).toBe(false);
    expect(view.revision).toMatchObject({ warranted: true, position: "80", positionScore: 80 });
    expect(view.revision?.target?.id).toBe("customer");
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
    expect(view.revision).toBeNull();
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

  it("shows opening, provisional, and final scores for a ledger-priced specialist", () => {
    const idx = 0; // "vc" is first in SPECIALIST_ROLES
    const unavailable4 = ["unavailable", "unavailable", "unavailable", "unavailable"];
    const at = (value: string) => unavailable4.map((v, i) => (i === idx ? value : v));
    const challenge = envelope("red_team", "challenge", {
      targetedRoles: ["vc"],
      questions: ["Which market claim is evidenced?"],
      challengeStatus: at("substantive"),
      challengeTarget: ["vc", "customer", "competitor", "engineer"],
      challengeSource: at("vc-source"),
      challengeClaim: at("claim text"),
      challengeAnchor: at("the total market figure"),
      challengeWhy: at("No source backs this specific number at all."),
      challengeMust: at("A sourced estimate must survive direct scrutiny."),
      challengeUnavailable: at("unavailable"),
      challengeFlawType: at("mislabeled_evidence"),
      challengeSupportsScore: at("true"),
      contradictionStatus: "none",
      contradictionAgents: [],
      contradictionSources: [],
      contradictionAnchors: [],
      contradictionExplanation: "There is no contradiction in the supplied claims.",
    });
    const opening = envelope("vc", "assessment", { score: 60, investmentPosition: "MAYBE" }, { positionLabel: "MAYBE" });
    const rebuttal = envelope("vc", "rebuttal", { score: 35, investmentPosition: "MAYBE" }, { positionLabel: "MAYBE", changed: true });
    const view = toCommitteeView(run({
      phase: "complete",
      messages: [
        { id: "vc-assessment", speaker: "vc", stage: "assessment", body: "x", envelope: opening, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "red-team-challenge", speaker: "red_team", stage: "challenge", body: "x", envelope: challenge, createdAt: "2026-01-01T00:01:00.000Z" },
        { id: "vc-rebuttal", speaker: "vc", stage: "rebuttal", body: "x", envelope: rebuttal, createdAt: "2026-01-01T00:02:00.000Z" },
      ],
    }));
    const vc = view.specialists.find((agent) => agent.id === "vc")!;
    expect(vc.initialScore).toBe(60);
    expect(vc.provisionalScore).toBe(35); // 60 - 25 (mislabeled_evidence)
    expect(vc.finalScore).toBe(35);
    expect(vc.ledgerEntries).toEqual([
      { id: "vc:challenge", flawType: "mislabeled_evidence", points: 25, anchor: "the total market figure", recovered: false },
    ]);
    const customer = view.specialists.find((agent) => agent.id === "customer")!;
    expect(customer.provisionalScore).toBeNull();
    expect(customer.ledgerEntries).toEqual([]);
  });
});
