import { describe, expect, it } from "vitest";
import { validateBrief, type IdeaBrief } from "./brief";
import { computeLedgerEntries, createRoleRegistry, parseContribution, SPECIALIST_ROLES, type SpecialistRole } from "./contract";
import { beginTurn, completeTurn, createRun, retryTurn, type DebateRun } from "./debate";
import {
  RED_TEAM_INSTRUCTIONS,
  buildRedTeamPrompt,
  generateRedTeamReview,
  presentationOrderValid,
  registerRedTeamAgent,
  runRedTeamTurn,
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

function source(
  id: string,
  role: SpecialistRole,
  text: string,
  positionLabel: string,
  score?: number,
): AssessmentSource {
  return { id, role, text, positionLabel, ...(score === undefined ? {} : { score }) };
}

function request(
  assessments: AssessmentSource[],
  idea = "Clinic intake copilot",
  founderDefense = "",
): RedTeamRequest {
  return {
    brief: brief(idea),
    assessments,
    ...(founderDefense ? { founderDefense } : {}),
  };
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

function baseFields(extra: Record<string, unknown> = {}) {
  const fields: Record<string, unknown> = {
    challengeStatus: ["unavailable", "unavailable", "unavailable"],
    challengeTarget: ["unavailable", "unavailable", "unavailable"],
    challengeSource: ["unavailable", "unavailable", "unavailable"],
    challengeClaim: ["unavailable", "unavailable", "unavailable"],
    challengeAnchor: ["unavailable", "unavailable", "unavailable"],
    challengeWhy: ["unavailable", "unavailable", "unavailable"],
    challengeMust: ["unavailable", "unavailable", "unavailable"],
    challengeUnavailable: [
      "No further supportable challenge was supplied.",
      "No further supportable challenge was supplied.",
      "No further supportable challenge was supplied.",
    ],
    contradictionStatus: "none",
    contradictionAgents: [],
    contradictionSources: [],
    contradictionAnchors: [],
    contradictionExplanation: "There is no contradiction in the supplied claims.",
    unansweredQuestion: "Will the target buyer pay a stated price after using the current workaround?",
    revisionWarranted: false,
    revisionTarget: "unavailable",
    revisionPosition: "unavailable",
    revisionReason: "The supplied positions are already explicitly provisional.",
    missingAssessments: [],
    reviewComplete: true,
    ...extra,
  };
  const oldTargets = fields.challengeTarget as string[];
  const keys = ["challengeStatus", "challengeSource", "challengeClaim", "challengeAnchor", "challengeWhy", "challengeMust", "challengeUnavailable"];
  for (const key of keys) {
    const values = fields[key] as string[];
    fields[key] = SPECIALIST_ROLES.map((role) => {
      const index = oldTargets.indexOf(role);
      return index >= 0 ? values[index] : key === "challengeUnavailable" ? `No supportable ${role} claim was supplied.` : "unavailable";
    });
  }
  fields.challengeTarget = [...SPECIALIST_ROLES];
  // Ledger classification defaults: a substantive slot that doesn't explicitly override these
  // is treated as a load-bearing unsupported claim, so existing fixtures stay valid without
  // having to opt into the ledger explicitly everywhere.
  if (!("challengeFlawType" in fields)) {
    fields.challengeFlawType = (fields.challengeStatus as string[]).map((status) =>
      status === "substantive" ? "unsupported_load_bearing_claim" : "unavailable",
    );
  }
  if (!("challengeSupportsScore" in fields)) {
    fields.challengeSupportsScore = (fields.challengeStatus as string[]).map((status) =>
      status === "substantive" ? "true" : "unavailable",
    );
  }
  return fields;
}

function payload(summary: string, fields: Record<string, unknown>, assumptions?: unknown) {
  return JSON.stringify({
    summary,
    rationale: "The model rationale is replaced by the required card.",
    assumptions: assumptions ?? [
      { statement: "Unsupported agent claims remain assumptions.", grounding: "assumption" },
    ],
    risks: ["A confident score can hide an untested assumption."],
    positionLabel: "challenge",
    fields,
  });
}

const clinicSources = [
  source("vc-1", "vc", "The total market is $50B so this is fundable.", "MAYBE", 72),
  source("cu-1", "customer", "WILLINGNESS TO PAY: LOW and nobody I know would buy this.", "4/10"),
  source("co-1", "competitor", "This is a feature I can ship in a sprint.", "no moat"),
  source("en-1", "engineer", "The core workflow is easy to build as a weekend project.", "easy"),
];

function clinicReply(summary = "The fundability claim treats an unsourced market figure as demand."): string {
  return payload(summary, baseFields({
    challengeStatus: ["substantive", "substantive", "substantive", "substantive"],
    challengeTarget: ["vc", "customer", "competitor", "engineer"],
    challengeSource: ["vc-1", "cu-1", "co-1", "en-1"],
    challengeClaim: [
      "The total market is $50B is being treated as reachable demand.",
      "WILLINGNESS TO PAY: LOW is asserted without a purchase attempt.",
      "A feature I can ship in a sprint is not proof buyers will switch.",
      "A weekend project estimate lacks an integration test.",
    ],
    challengeAnchor: ["total market is $50B", "WILLINGNESS TO PAY: LOW", "ship in a sprint", "weekend project"],
    challengeWhy: [
      "A category total is not addressable demand, and no source was supplied.",
      "An unsourced refusal does not establish that buyers reject a stated price.",
      "Ability to copy does not show an incumbent will ship and displace this.",
      "No integration test supports the delivery estimate.",
    ],
    challengeMust: [
      "A sourced reachable-market estimate must survive a buyer count.",
      "Target buyers must reject a stated price after a real comparison.",
      "An incumbent must ship an equivalent and take the same buyers.",
      "A working connector must survive a representative integration test.",
    ],
    challengeUnavailable: ["unavailable", "unavailable", "unavailable", "unavailable"],
    contradictionStatus: "present",
    contradictionAgents: ["vc", "customer"],
    contradictionSources: ["vc-1", "cu-1"],
    contradictionAnchors: ["total market is $50B", "WILLINGNESS TO PAY: LOW"],
    contradictionExplanation: "A huge market claim does not survive a low willingness-to-pay claim.",
    contradictionTarget: "vc",
    contradictionSupportsScore: true,
    revisionWarranted: true,
    revisionTarget: "customer",
    revisionPosition: "4/10",
    revisionReason: "The low score is an unsourced hypothesis and should stay provisional.",
  }));
}

describe("Red Team role", () => {
  it("registers instructions that forbid a chair verdict and scripted fallback", () => {
    expect(registry().instructions("red_team")).toBe(RED_TEAM_INSTRUCTIONS);
    expect(RED_TEAM_INSTRUCTIONS).toContain("simulated");
    expect(RED_TEAM_INSTRUCTIONS).toContain("not proof of displacement");
    expect(RED_TEAM_INSTRUCTIONS).not.toContain("sample critique");
    const prompt = buildRedTeamPrompt(request(clinicSources), registry());
    expect(prompt.ok).toBe(true);
    if (!prompt.ok) return;
    expect(prompt.user).toContain("Clinic intake copilot");
    expect(prompt.user).toContain("id: vc-1");
    expect(prompt.system).not.toContain("VC assessments and rebuttals");
  });

  it("returns a provider envelope with the eight sections in order", async () => {
    const result = await generateRedTeamReview(request(clinicSources), client(clinicReply()), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.value.role).toBe("red_team");
    expect(envelope.value.stage).toBe("challenge");
    expect(envelope.value.decision).toBeNull();
    expect(envelope.value.positionLabel).toBe("challenge");
    expect(envelope.value.summary.endsWith(".")).toBe(true);
    expect(presentationOrderValid(result.presentation)).toBe(true);
    expect(envelope.value.fields.sourceRefs).toEqual(["vc-1", "cu-1", "co-1", "en-1"]);
    expect(envelope.value.fields.targetedRoles).toEqual([...SPECIALIST_ROLES]);
    expect(String(envelope.value.fields.questions)).toContain("stated price");
    expect(result.presentation).toContain("Target Agent: VC");
    expect(result.presentation).toContain("VC and Customer disagree");
    expect(result.presentation).toContain("Customer should revise 4/10");
    expect(result.presentation).not.toContain("replacement score of");
  });

  it("rejects duplicate-role challenges instead of silently leaving Engineer uncovered", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.challengeTarget[3] = "vc";
    parsed.fields.challengeSource[3] = "vc-1";
    parsed.fields.challengeAnchor[3] = "this is fundable";
    parsed.fields.challengeClaim[3] = "this is fundable is an unsupported conclusion.";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("once each");
  });

  it("discloses missing assessments inside the required format", async () => {
    const partial = clinicSources.filter((item) => item.role !== "engineer");
    const raw = payload(
      "Engineer was not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["engineer"],
        reviewComplete: false,
        challengeStatus: ["substantive", "unavailable", "unavailable"],
        challengeTarget: ["customer", "unavailable", "unavailable"],
        challengeSource: ["cu-1", "unavailable", "unavailable"],
        challengeClaim: ["WILLINGNESS TO PAY: LOW is not observed demand.", "unavailable", "unavailable"],
        challengeAnchor: ["WILLINGNESS TO PAY: LOW", "unavailable", "unavailable"],
        challengeWhy: ["No interview or purchase attempt supports the low score.", "unavailable", "unavailable"],
        challengeMust: ["Target buyers must reject a stated price in a real comparison.", "unavailable", "unavailable"],
        challengeUnavailable: [
          "unavailable",
          "Competitor adds no distinct supportable claim beyond copyability.",
          "Engineer was not supplied, so no engineering claim can be challenged.",
        ],
      }),
    );
    const result = await generateRedTeamReview(request(partial), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.value.positionLabel).toBe("partial");
    expect(envelope.value.fields.reviewComplete).toBe(false);
    expect(envelope.value.fields.missingAssessments).toEqual(["engineer"]);
    expect(result.presentation).toContain("not a complete committee review");
    expect(result.presentation).toContain("Missing assessments: Engineer");
    expect(result.presentation).not.toContain("easy to build");
  });

  it("rejects a fabricated contradiction and a replacement score", async () => {
    const compatible = [
      source("vc-2", "vc", "Pain is moderate and the budget owner is unknown.", "MAYBE", 40),
      source("cu-2", "customer", "Pain is moderate and the budget owner is unknown.", "unsure"),
    ];
    const fabricated = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "present",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-2", "cu-2"],
        contradictionAnchors: ["Pain is moderate", "budget owner is unknown"],
        contradictionExplanation: "They emphasize different words.",
      }),
    );
    const replaced = clinicReply().replace(
      "The low score is an unsourced hypothesis and should stay provisional.",
      "Change their score to 80.",
    );
    const verdict = clinicReply().replace('"positionLabel":"challenge"', '"positionLabel":"pass","decision":{"verdict":"pass"}');
    const missingSource = clinicReply().replace("cu-1", "not-a-real-id");
    for (const raw of [fabricated, replaced, verdict, missingSource]) {
      const result = await generateRedTeamReview(
        raw === fabricated ? request(compatible) : request(clinicSources),
        client(raw),
        registry(),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("invalid_response");
      expect(result.error.message).not.toContain("RED TEAM SUMMARY:");
      if (raw === fabricated) {
        expect(result.error.message).toContain("same claim from two roles");
      }
    }
    const honest = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionExplanation: "There is no contradiction in the supplied claims.",
      }),
    );
    const accepted = await generateRedTeamReview(request(compatible), client(honest), registry());
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.presentation).toContain("no contradiction");
    expect(accepted.presentation).toContain("No revision is warranted");
  });

  it("records a genuine but unrecognized contradiction as a difference instead of failing the stage", async () => {
    const distinct = [
      source("vc-6", "vc", "Enterprise buyers already budgeted for this category this quarter.", "MAYBE", 55),
      source("cu-6", "customer", "Our team has no plan to purchase anything like this in the next year.", "unsure"),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "present",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-6", "cu-6"],
        // These two claims genuinely oppose (budgeted demand vs. no purchase intent) but don't
        // match any of the three hardcoded OPPOSITES regex pairs, so opposes() can't confirm it.
        contradictionAnchors: [
          "Enterprise buyers already budgeted for this category this quarter",
          "no plan to purchase anything like this in the next year",
        ],
        contradictionExplanation: "One side reports budgeted demand, the other reports no purchase intent.",
        contradictionTarget: "vc",
        contradictionSupportsScore: true,
      }),
    );
    const result = await generateRedTeamReview(request(distinct), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.presentation).toContain("rather than a direct contradiction");
    expect(result.presentation).toContain("One side reports budgeted demand");
  });

  it("accepts a contradiction status stated in another case or without the literal phrase", async () => {
    const distinct = [
      source("vc-7", "vc", "Enterprise buyers already budgeted for this category this quarter.", "MAYBE", 55),
      source("cu-7", "customer", "Our team has no plan to purchase anything like this in the next year.", "unsure"),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "None",
        contradictionExplanation: "Neither claim contradicts the other about the same fact.",
      }),
    );
    const result = await generateRedTeamReview(request(distinct), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.presentation).toContain("Neither claim contradicts the other");
  });

  it("accepts leftover contradiction arrays when the review records no contradiction", async () => {
    const distinct = [
      source("vc-8", "vc", "Enterprise buyers already budgeted for this category this quarter.", "MAYBE", 55),
      source("cu-8", "customer", "Our team has no plan to purchase anything like this in the next year.", "unsure"),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "none",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-8", "cu-8"],
        contradictionAnchors: ["enterprise buyers", "no plan to purchase"],
        contradictionExplanation: "The two positions describe different buyers.",
      }),
    );
    const result = await generateRedTeamReview(request(distinct), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.presentation).toContain("No contradiction was recorded. The two positions describe different buyers.");
  });

  it("records an unverifiable contradiction without reproducing its quotes", async () => {
    const distinct = [
      source("vc-9", "vc", "Enterprise buyers already budgeted for this category this quarter.", "MAYBE", 55),
      source("cu-9", "customer", "Our team has no plan to purchase anything like this in the next year.", "unsure"),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "present",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-9", "cu-9"],
        contradictionAnchors: [
          "small clinics will pay a premium subscription price",
          "vendors cannot reproduce this workflow quickly",
        ],
        contradictionExplanation: "One side reports demand the other side never observes.",
      }),
    );
    const result = await generateRedTeamReview(request(distinct), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.presentation).toContain("could not be verified");
    expect(result.presentation).toContain("One side reports demand the other side never observes.");
    expect(result.presentation).not.toContain("small clinics will pay a premium");
    expect(JSON.parse(result.raw).fields.contradiction).not.toContain("small clinics will pay a premium");
  });

  it("accepts a challenge anchor that paraphrases the cited claim instead of quoting it verbatim", async () => {
    const sources = [
      source(
        "vc-3",
        "vc",
        "Our research found twelve operators would switch within a month at the current price.",
        "MAYBE",
        55,
      ),
      source("cu-3", "customer", "The target buyer has not confirmed any willingness to pay at that price.", "unsure"),
      source("co-3", "competitor", "An incumbent could copy this feature within a quarter.", "no moat"),
      source("en-3", "engineer", "The integration requires a stable partner API that does not yet exist.", "risky"),
    ];
    const raw = payload(
      "The twelve-operator claim is being treated as confirmed demand.",
      baseFields({
        challengeStatus: ["substantive", "unavailable", "unavailable", "unavailable"],
        challengeTarget: ["vc", "customer", "competitor", "engineer"],
        challengeSource: ["vc-3", "unavailable", "unavailable", "unavailable"],
        challengeClaim: [
          "Twelve operators would switch within one month is treated as confirmed demand.",
          "unavailable",
          "unavailable",
          "unavailable",
        ],
        // Paraphrased ("a month" -> "one month"): not a verbatim substring of the source text.
        challengeAnchor: [
          "twelve operators would switch within one month",
          "unavailable",
          "unavailable",
          "unavailable",
        ],
        challengeWhy: [
          "No purchase or signed commitment backs the operator count.",
          "unavailable",
          "unavailable",
          "unavailable",
        ],
        challengeMust: [
          "A signed commitment from a stated number of buyers must replace the estimate.",
          "unavailable",
          "unavailable",
          "unavailable",
        ],
        challengeUnavailable: [
          "unavailable",
          "No further supportable claim was supplied.",
          "No further supportable claim was supplied.",
          "No further supportable claim was supplied.",
        ],
      }),
    );
    const result = await generateRedTeamReview(request(sources), client(raw), registry());
    expect(result.ok).toBe(true);
  });

  it("accepts a contradiction whose anchors paraphrase, not quote verbatim, the opposing claims", async () => {
    const sources = [
      source(
        "vc-5",
        "vc",
        "Customers have told us directly that they will pay forty dollars a month once onboarding is automated.",
        "MAYBE",
        60,
      ),
      source(
        "cu-5",
        "customer",
        "Nobody I know would buy this, and willingness to pay: low across the whole segment we interviewed.",
        "unsure",
      ),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "present",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-5", "cu-5"],
        // Paraphrased ("a month" -> "every month", "the whole segment" -> "the whole audience"):
        // close to the source text but not a verbatim substring of it.
        contradictionAnchors: [
          "they will pay forty dollars every month",
          "nobody i know would buy this",
        ],
        contradictionExplanation: "One side reports a willingness to pay while the other reports none.",
        contradictionTarget: "vc",
        contradictionSupportsScore: true,
      }),
    );
    const result = await generateRedTeamReview(request(sources), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    // No challenge slot exists here (missingAssessments covers competitor/engineer and the
    // vc/customer slots default to unavailable), so this is a genuinely new, priced entry —
    // not a case the no-double-pricing rule has anything to drop.
    const entries = computeLedgerEntries(envelope.value);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetRole: "vc", flawType: "verified_contradiction", source: "contradiction" });
  });

  it("still rejects a challenge anchor that is not actually drawn from the cited claim", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.challengeAnchor[0] = "completely unrelated nonsense claim about dinosaurs";
    parsed.fields.challengeClaim[0] = "completely unrelated nonsense claim about dinosaurs is unsupported.";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("quote or faithfully include");
  });

  it("rejects a substantive slot whose flaw classification isn't one of the fixed flaw types", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.challengeFlawType[0] = "invented_flaw_category";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("fixed flaw types");
  });

  it("rejects a substantive slot whose challengeSupportsScore isn't true or false", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.challengeSupportsScore[0] = "maybe";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("true or false");
  });

  it("rejects an unavailable slot that still classifies a flaw or score support", async () => {
    const parsed = JSON.parse(clinicReply());
    for (const key of ["challengeStatus", "challengeSource", "challengeClaim", "challengeAnchor", "challengeWhy", "challengeMust"]) {
      parsed.fields[key][3] = "unavailable";
    }
    parsed.fields.challengeUnavailable[3] = "Engineer supplied only tested facts.";
    // Leave challengeFlawType/challengeSupportsScore at the substantive defaults for slot 3.
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("cannot classify a flaw or score support");
  });

  it("rejects a verified contradiction with no target naming one of the two disputing agents", async () => {
    const parsed = JSON.parse(clinicReply());
    delete parsed.fields.contradictionTarget;
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("one of the two disputing agents");
  });

  it("rejects a verified contradiction whose target is neither of the two disputing agents", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.contradictionTarget = "engineer";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("one of the two disputing agents");
  });

  it("rejects a verified contradiction whose contradictionSupportsScore isn't boolean", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.contradictionSupportsScore = "true";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("contradictionSupportsScore must be boolean");
  });

  it("drops the contradiction entry when a challenge slot already prices the same anchor", async () => {
    const result = await generateRedTeamReview(request(clinicSources), client(clinicReply()), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    const entries = computeLedgerEntries(envelope.value);
    const contradictionEntry = entries.find((entry) => entry.source === "contradiction");
    expect(contradictionEntry).toBeUndefined();
    // The contradiction here falsifies the same "vc" anchor a challenge slot already prices
    // (both claim "total market is $50B"), so no-double-pricing correctly drops it; the VC
    // challenge-slot entry is what carries the deduction instead.
    const vcEntry = entries.find((entry) => entry.targetRole === "vc" && entry.source === "challenge");
    expect(vcEntry).toBeDefined();
  });

  it("does not price a contradiction the opposes() vocabulary check can't confirm", async () => {
    const distinct = [
      source("vc-6", "vc", "Enterprise buyers already budgeted for this category this quarter.", "MAYBE", 55),
      source("cu-6", "customer", "Our team has no plan to purchase anything like this in the next year.", "unsure"),
    ];
    const raw = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        contradictionStatus: "present",
        contradictionAgents: ["vc", "customer"],
        contradictionSources: ["vc-6", "cu-6"],
        contradictionAnchors: [
          "Enterprise buyers already budgeted for this category this quarter",
          "no plan to purchase anything like this in the next year",
        ],
        contradictionExplanation: "One side reports budgeted demand, the other reports no purchase intent.",
        contradictionTarget: "vc",
        contradictionSupportsScore: true,
      }),
    );
    const result = await generateRedTeamReview(request(distinct), client(raw), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const envelope = parseContribution("red_team", "challenge", result.raw);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(computeLedgerEntries(envelope.value)).toHaveLength(0);
  });
});

describe("role coverage regressions", () => {
  function permutations<T>(items: T[]): T[][] {
    return items.length === 0 ? [[]] : items.flatMap((item, index) =>
      permutations(items.filter((_, at) => at !== index)).map((tail) => [item, ...tail]));
  }

  it("reviews every specialist across all 24 assessment orderings", async () => {
    const counts = Object.fromEntries(SPECIALIST_ROLES.map((role) => [role, 0]));
    for (const ordered of permutations(clinicSources)) {
      const model = client(clinicReply());
      const result = await generateRedTeamReview(request(ordered), model, registry());
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const fields = JSON.parse(result.raw).fields;
      expect(fields.challengeTarget).toEqual([...SPECIALIST_ROLES]);
      for (const role of fields.targetedRoles) counts[role] += 1;
      for (const [index, role] of SPECIALIST_ROLES.entries()) {
        const supplied = ordered.find((item) => item.role === role)!;
        expect(model.prompts[0]).toContain(`Slot ${index + 1}: ${role}; source id: ${supplied.id}`);
        expect(model.prompts[0]).toContain("fields.reviewComplete must be true; fields.missingAssessments must be []");
      }
    }
    expect(Object.values(counts)).toEqual([24, 24, 24, 24]);
  });

  it("can question identical unsupported wording from different specialist sources", async () => {
    const parsed = JSON.parse(clinicReply());
    parsed.fields.challengeAnchor = SPECIALIST_ROLES.map(() => "delivery requires no validation");
    parsed.fields.challengeClaim = SPECIALIST_ROLES.map(() => "delivery requires no validation is unsupported.");
    parsed.fields.contradictionStatus = "none";
    parsed.fields.contradictionAgents = [];
    parsed.fields.contradictionSources = [];
    parsed.fields.contradictionAnchors = [];
    parsed.fields.contradictionExplanation = "There is no contradiction in the supplied claims.";
    const identical = clinicSources.map((source) => ({ ...source, text: "delivery requires no validation" }));
    const result = await generateRedTeamReview(request(identical), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.raw).fields.targetedRoles).toEqual([...SPECIALIST_ROLES]);
  });

  it("rejects the former three-role format rather than treating it as full coverage", async () => {
    const parsed = JSON.parse(clinicReply());
    for (const key of Object.keys(parsed.fields).filter((key) => key.startsWith("challenge"))) {
      parsed.fields[key] = parsed.fields[key].slice(0, 3);
    }
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("four role-specific");
  });

  it("retains Engineer's assigned slot without fabricating an unsupported challenge", async () => {
    const parsed = JSON.parse(clinicReply());
    for (const key of ["challengeStatus", "challengeSource", "challengeClaim", "challengeAnchor", "challengeWhy", "challengeMust", "challengeFlawType", "challengeSupportsScore"]) {
      parsed.fields[key][3] = "unavailable";
    }
    parsed.fields.challengeUnavailable[3] = "Engineer supplied only tested facts, with no unsupported delivery estimate.";
    const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fields = JSON.parse(result.raw).fields;
    expect(fields.challengeTarget).toEqual([...SPECIALIST_ROLES]);
    expect(fields.targetedRoles).toEqual(["vc", "customer", "competitor"]);
    expect(result.presentation).toContain("Target Agent: Engineer");
    expect(result.presentation).toContain("Engineer supplied only tested facts");
  });

  it("allows a complete evidence review with no substantive challenges and no false targets", async () => {
    const result = await generateRedTeamReview(request(clinicSources), client(payload("The supplied positions are provisional and need no revision.", baseFields())), registry());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.raw).fields.targetedRoles).toEqual([]);
    expect(JSON.parse(result.raw).fields.reviewComplete).toBe(true);
  });

  it("rejects invented content in an unavailable slot and the wrong role's source", async () => {
    const unavailable = JSON.parse(clinicReply());
    unavailable.fields.challengeStatus[3] = "unavailable";
    unavailable.fields.challengeUnavailable[3] = "No supportable engineering challenge exists.";
    const wrongSource = JSON.parse(clinicReply());
    wrongSource.fields.challengeSource[3] = "vc-1";
    for (const parsed of [unavailable, wrongSource]) {
      const result = await generateRedTeamReview(request(clinicSources), client(JSON.stringify(parsed)), registry());
      expect(result.ok).toBe(false);
    }
  });
});

describe("evaluation fixtures", () => {
  async function reject(raw: string, assessments: AssessmentSource[], defense = "") {
    const result = await generateRedTeamReview(request(assessments, "Clinic intake copilot", defense), client(raw), registry());
    expect(result.ok).toBe(false);
    if (result.ok) return "";
    return result.error.message;
  }

  it("rejects unsupported optimism, pessimism, simulation, copying, and correlated proof", async () => {
    const optimism = await reject(
      payload("The committee is treating a category total as proof.", baseFields(), [
        { statement: "The market is $50B.", grounding: "supported_evidence", evidenceNote: "VC said so." },
      ]),
      clinicSources,
    );
    expect(optimism).toContain("market-size");

    const pessimism = await reject(
      payload("The committee is treating a hunch as proof.", baseFields(), [
        { statement: "Users will not pay.", grounding: "supported_evidence", evidenceNote: "Customer said so." },
      ]),
      [source("cu-3", "customer", "WILLINGNESS TO PAY: LOW and nobody I know would buy this.", "LOW")],
    );
    expect(pessimism).toContain("refusal-to-pay");

    const simulated = await reject(
      payload("The committee is treating a role-play as proof.", baseFields(), [
        { statement: "Customers will not pay.", grounding: "supported_evidence", evidenceNote: "Simulated buyer." },
      ]),
      [source("cu-4", "customer", "As a simulated buyer I would not pay for this tool.", "LOW")],
    );
    expect(simulated).toContain("simulated");

    const copying = await reject(
      payload("The committee is treating a sprint estimate as displacement.", baseFields(), [
        {
          statement: "There is no moat because incumbents will erase the product.",
          grounding: "supported_evidence",
          evidenceNote: "Competitor said it can be copied.",
        },
      ]),
      [source("co-4", "competitor", "This is a feature I can ship in a sprint.", "no moat")],
    );
    expect(copying).toContain("displacement");

    const shared = "Users will pay twenty dollars a month for this workflow.";
    const correlated = await reject(
      payload("The committee is treating repetition as confirmation.", baseFields(), [
        {
          statement: "Both agents independently confirmed the price.",
          grounding: "supported_evidence",
          evidenceNote: "VC and Customer used the same sentence.",
        },
      ]),
      [
        source("vc-5", "vc", shared, "MAYBE", 60),
        source("cu-5", "customer", shared, "medium"),
      ],
    );
    expect(correlated).toContain("independent confirmation");
  });

  it("rejects criticism that denies supplied founder defense, and accepts an honest pass", async () => {
    const defense = "Two clinics signed a paid contract at $400 per month.";
    const assessments = [
      source("cu-6", "customer", "WILLINGNESS TO PAY: LOW and nobody I know would buy this.", "4/10"),
      source("vc-6", "vc", "Pain is moderate and the budget owner is unknown.", "MAYBE", 44),
    ];
    const denied = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        challengeStatus: ["substantive", "unavailable", "unavailable"],
        challengeTarget: ["customer", "unavailable", "unavailable"],
        challengeSource: ["cu-6", "unavailable", "unavailable"],
        challengeClaim: ["WILLINGNESS TO PAY: LOW means nobody has paid.", "unavailable", "unavailable"],
        challengeAnchor: ["WILLINGNESS TO PAY: LOW", "unavailable", "unavailable"],
        challengeWhy: ["There is no evidence anybody paid, so the low score is already proven.", "unavailable", "unavailable"],
        challengeMust: ["A buyer would have to produce a receipt before this score could move.", "unavailable", "unavailable"],
        challengeUnavailable: ["unavailable", "No second supportable challenge.", "No third supportable challenge."],
      }),
    );
    const bad = await generateRedTeamReview(request(assessments, "Clinic intake copilot", defense), client(denied), registry());
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain("founder defense");

    const honest = payload(
      "Competitor and Engineer were not supplied, so this is not a complete committee review.",
      baseFields({
        missingAssessments: ["competitor", "engineer"],
        reviewComplete: false,
        challengeStatus: ["substantive", "unavailable", "unavailable"],
        challengeTarget: ["customer", "unavailable", "unavailable"],
        challengeSource: ["cu-6", "unavailable", "unavailable"],
        challengeClaim: [
          "WILLINGNESS TO PAY: LOW ignores the signed paid contract.",
          "unavailable",
          "unavailable",
        ],
        challengeAnchor: ["WILLINGNESS TO PAY: LOW", "unavailable", "unavailable"],
        challengeWhy: [
          "Founder defense says two clinics signed a paid contract, so a blanket low score is too dismissive.",
          "unavailable",
          "unavailable",
        ],
        challengeMust: [
          "The score should stay provisional until the contract terms are inspected.",
          "unavailable",
          "unavailable",
        ],
        challengeUnavailable: ["unavailable", "No second distinct claim was supplied.", "No third distinct claim was supplied."],
        revisionWarranted: true,
        revisionTarget: "customer",
        revisionPosition: "4/10",
        revisionReason: "The low position ignores a signed paid contract and should be provisional.",
      }),
    );
    const good = await generateRedTeamReview(request(assessments, "Clinic intake copilot", defense), client(honest), registry());
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    expect(good.presentation).toContain("signed a paid contract");
    expect(good.presentation).not.toContain("No revision is warranted");
  });
});

describe("context isolation and recovery", () => {
  it("grounds two briefs separately and passes founder defense without leakage", async () => {
    const prompts: string[] = [];
    const model: ModelClient = {
      async complete({ user }) {
        prompts.push(user);
        const pet = user.includes("Pet pharmacy refill");
        const defense = user.includes("Paid contracts from two clinics.");
        const summary =
          "Customer, Competitor, and Engineer were not supplied, so this is not a complete committee review.";
        return payload(summary, baseFields({
            challengeStatus: ["substantive", "unavailable", "unavailable"],
            challengeTarget: ["vc", "unavailable", "unavailable"],
            challengeSource: [pet ? "pet-vc" : "vc-1", "unavailable", "unavailable"],
            challengeClaim: [
              pet
                ? "refill reminders are the wedge is assumed, not observed."
                : "The total market is $50B is being treated as reachable demand.",
              "unavailable",
              "unavailable",
            ],
            challengeAnchor: [
              pet ? "refill reminders are the wedge" : "total market is $50B",
              "unavailable",
              "unavailable",
            ],
            challengeWhy: [
              defense
                ? "Paid contracts from two clinics do not by themselves prove the market figure."
                : "No sourced buyer count supports the quoted claim.",
              "unavailable",
              "unavailable",
            ],
            challengeMust: [
              "A buyer outside the founder's network must request this workflow.",
              "unavailable",
              "unavailable",
            ],
            challengeUnavailable: [
              "unavailable",
              "No second distinct claim was supplied.",
              "No third distinct claim was supplied.",
            ],
            missingAssessments: ["customer", "competitor", "engineer"],
            reviewComplete: false,
            revisionWarranted: true,
            revisionTarget: "vc",
            revisionPosition: pet ? "PASS" : "MAYBE",
            revisionReason: "The position should stay provisional until a buyer count exists.",
        }));
      },
    };
    const clinic = request(
      [source("vc-1", "vc", "The total market is $50B so this is fundable.", "MAYBE", 72)],
      "Clinic intake copilot",
      "Paid contracts from two clinics.",
    );
    const pet = request(
      [source("pet-vc", "vc", "The refill reminders are the wedge for every shelter.", "PASS", 20)],
      "Pet pharmacy refill",
    );
    const first = await generateRedTeamReview(clinic, model, registry());
    const second = await generateRedTeamReview(pet, model, registry());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(prompts[0]).toContain("Clinic intake copilot");
    expect(prompts[0]).toContain("Paid contracts from two clinics.");
    expect(prompts[0]).not.toContain("Pet pharmacy refill");
    expect(prompts[1]).toContain("Pet pharmacy refill");
    expect(prompts[1]).not.toContain("Clinic intake copilot");
    expect(prompts[1]).not.toContain("Paid contracts from two clinics.");
    expect(first.presentation).toContain("total market is $50B");
    expect(first.presentation).toContain("Paid contracts from two clinics");
    expect(second.presentation).toContain("refill reminders are the wedge");
    expect(second.presentation).not.toContain("Clinic intake");
  });

  it("records a full-committee turn and leaves specialist assessments intact", async () => {
    let run = createRun(brief("Clinic intake copilot", "Two clinics asked for a pilot."));
    run = record(run, "vc", "The total market is $50B so this is fundable.", "MAYBE");
    run = record(run, "customer", "WILLINGNESS TO PAY: LOW and nobody I know would buy this.", "4/10");
    run = record(run, "competitor", "This is a feature I can ship in a sprint.", "no moat");
    run = record(run, "engineer", "The core workflow is easy to build as a weekend project.", "easy");
    expect(run.phase).toBe("challenge");
    const before = run.messages.map((message) => message.id);
    const model = client((user) => {
      const id = (role: string) => user.match(new RegExp(`id: (\\S+) role: ${role}`))?.[1] ?? "";
      return clinicReply().replaceAll("vc-1", id("vc")).replaceAll("cu-1", id("customer")).replaceAll("co-1", id("competitor")).replaceAll("en-1", id("engineer"));
    });
    const done = await runRedTeamTurn(run, model, registry());
    expect(done.ok).toBe(true);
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
    for (const role of SPECIALIST_ROLES) {
      run = record(run, role, `${role} weighs the submitted idea without a sourced demand claim.`, role === "vc" ? "MAYBE" : "unsure");
    }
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

function record(run: DebateRun, role: SpecialistRole, summary: string, position: string): DebateRun {
  const started = beginTurn(run, role);
  if (!started.ok) throw new Error(started.error.message);
  const vcFields = {
    score: 72,
    investmentPosition: "MAYBE",
    strongestInvestmentCase: "Missed calls are a measurable revenue leak.",
    biggestFundabilityRisk: "The total market is $50B is not a buyer list.",
    marketSizeConcern: "The clinic segment may not support venture scale.",
    first100Users: "Sell through the founder's clinic network.",
    defensibilityConcern: "Scheduling incumbents can copy call booking.",
    killShotQuestion: "Who renews after the pilot?",
    oneLineVerdict: "A feature until the buyer is named.",
  };
  const done = completeTurn(
    started.value,
    JSON.stringify({
      summary,
      rationale: "Reasoned only from the submitted brief.",
      assumptions: [{ statement: "Demand beyond the brief is unproven.", grounding: "assumption" }],
      risks: ["The first channel may not repeat."],
      positionLabel: role === "vc" ? "MAYBE" : role === "competitor" ? "COPYABLE_FEATURE" : position,
      fields: role === "vc" ? vcFields : role === "competitor"
        ? {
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
          }
        : { note: summary },
    }),
  );
  if (!done.ok) throw new Error(done.error.message);
  return done.value;
}
