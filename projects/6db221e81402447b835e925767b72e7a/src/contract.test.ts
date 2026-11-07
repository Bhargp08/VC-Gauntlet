import { describe, expect, it } from "vitest";
import {
  FLAW_POINTS,
  LEDGER_CAP,
  SPECIALIST_ROLES,
  boundedScore,
  chairVerdictFromVcPosition,
  computeLedgerEntries,
  isChairVerdict,
  isResolutionStructurallyValid,
  isVcPosition,
  ledgerDeductionTotal,
  matchResolutions,
  parseContribution,
  type LedgerEntry,
  type LedgerResolution,
  type SpecialistRole,
} from "./contract";

function unavailable4(): string[] {
  return SPECIALIST_ROLES.map(() => "unavailable");
}

function withSlot(
  role: SpecialistRole,
  flawType: string,
  supportsScore: "true" | "false",
  anchor = "the stated figure",
): Record<string, string[]> {
  const idx = SPECIALIST_ROLES.indexOf(role);
  const at = (value: string) => unavailable4().map((v, i) => (i === idx ? value : v));
  return {
    challengeStatus: at("substantive"),
    challengeSource: at(`${role}-source`),
    challengeClaim: at("claim text"),
    challengeAnchor: at(anchor),
    challengeWhy: at("No source backs this specific number at all."),
    challengeMust: at("A sourced estimate must survive direct scrutiny."),
    challengeUnavailable: at("unavailable"),
    challengeFlawType: at(flawType),
    challengeSupportsScore: at(supportsScore),
  };
}

function ledgerEnvelope(targetedRoles: SpecialistRole[], overrides: Record<string, unknown> = {}) {
  const fields = {
    targetedRoles,
    questions: targetedRoles.length > 0 ? ["What evidence backs this?"] : ["No supportable challenge remains."],
    challengeStatus: unavailable4(),
    challengeTarget: [...SPECIALIST_ROLES],
    challengeSource: unavailable4(),
    challengeClaim: unavailable4(),
    challengeAnchor: unavailable4(),
    challengeWhy: unavailable4(),
    challengeMust: unavailable4(),
    challengeUnavailable: unavailable4(),
    challengeFlawType: unavailable4(),
    challengeSupportsScore: unavailable4(),
    contradictionStatus: "none",
    contradictionAgents: [],
    contradictionSources: [],
    contradictionAnchors: [],
    contradictionExplanation: "There is no contradiction in the supplied claims.",
    ...overrides,
  };
  const result = parseContribution(
    "red_team",
    "challenge",
    JSON.stringify({
      summary: "The challenge targets an unsourced estimate.",
      rationale: "x",
      assumptions: [],
      risks: ["A confident score can hide an untested claim."],
      positionLabel: "challenge",
      fields,
    }),
  );
  if (!result.ok) throw new Error(`ledger fixture invalid: ${result.error.message}`);
  return result.value;
}

const vcJson = JSON.stringify({
  summary: "Distribution is the constraint.",
  rationale: "The buyer and the user are different, and the first channel is unnamed.",
  assumptions: [
    {
      statement: "The category is large enough to support a venture outcome.",
      grounding: "assumption",
    },
  ],
  risks: ["Customer acquisition may cost more than the contract value."],
  positionLabel: "MAYBE",
  fields: {
    score: 46,
    investmentPosition: "MAYBE",
    strongestInvestmentCase: "A painful workflow with a budget owner.",
    biggestFundabilityRisk: "It may be a feature, not a company.",
    marketSizeConcern: "The named buyer may be too narrow for a venture outcome.",
    first100Users: "Sell alongside the founder's existing design partners.",
    defensibilityConcern: "A larger clinic suite can copy the workflow.",
    killShotQuestion: "Who signs the first ten contracts?",
    oneLineVerdict: "Real pain, unproven company.",
  },
});

describe("shared envelope", () => {
  it("keeps VC MAYBE distinct from the Chair pivot verdict", () => {
    expect(isVcPosition("MAYBE")).toBe(true);
    expect(isChairVerdict("MAYBE")).toBe(false);
    expect(isChairVerdict("pivot")).toBe(true);
    expect(isVcPosition("pivot")).toBe(false);
    expect(chairVerdictFromVcPosition("MAYBE")).toBeNull();
    const parsed = parseContribution("vc", "assessment", vcJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.vc?.investmentPosition).toBe("MAYBE");
    expect(parsed.value.vc?.marketSizeConcern).toContain("too narrow");
    expect(parsed.value.vc?.defensibilityConcern).toContain("copy");
    expect(parsed.value.decision).toBeNull();
  });

  it("accepts INVEST and PASS and rejects a scorecard missing the new concerns", () => {
    const fields = JSON.parse(vcJson) as {
      positionLabel: string;
      fields: Record<string, string | number>;
    };
    for (const position of ["INVEST", "PASS"] as const) {
      fields.positionLabel = position;
      fields.fields.investmentPosition = position;
      fields.fields.score = position === "INVEST" ? 82 : 18;
      const parsed = parseContribution("vc", "assessment", JSON.stringify(fields));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.vc?.investmentPosition).toBe(position);
    }
    delete fields.fields.marketSizeConcern;
    fields.positionLabel = "MAYBE";
    fields.fields.investmentPosition = "MAYBE";
    expect(parseContribution("vc", "assessment", JSON.stringify(fields)).ok).toBe(false);
    fields.fields.marketSizeConcern = "Narrow buyer.";
    delete fields.fields.defensibilityConcern;
    expect(parseContribution("vc", "assessment", JSON.stringify(fields)).ok).toBe(false);
  });

  it("rejects a specialist pivot label and generated citations", () => {
    const pivot = parseContribution(
      "customer",
      "assessment",
      JSON.stringify({
        summary: "Maybe pivot the buyer.",
        rationale: "The user will not pay.",
        assumptions: [{ statement: "Nobody pays.", grounding: "assumption" }],
        risks: ["No budget."],
        positionLabel: "pivot",
        fields: {},
      }),
    );
    expect(pivot.ok).toBe(false);

    const citedPayload = JSON.parse(vcJson) as Record<string, unknown>;
    citedPayload.citations = ["https://example.com"];
    const cited = parseContribution("vc", "assessment", JSON.stringify(citedPayload));
    expect(cited.ok).toBe(false);
  });

  it("normalises rebuttal changed/changeReason shape slips without inventing a decision", () => {
    const base = {
      summary: "The buyer still will not switch.",
      rationale: "Switching cost outweighs the call-booking gain.",
      assumptions: [{ statement: "Payment intent is untested.", grounding: "assumption" }],
      risks: ["The buyer may not switch."],
      positionLabel: "skeptical",
      fields: { adoptionScore: 42 },
      changed: true,
      changeReason: "The challenge confirmed switching friction.",
    };

    const asStrings = parseContribution(
      "customer",
      "rebuttal",
      JSON.stringify({ ...base, changed: "true", changeReason: "The challenge confirmed switching friction." }),
    );
    expect(asStrings.ok, JSON.stringify(asStrings)).toBe(true);
    if (asStrings.ok) expect(asStrings.value.changed).toBe(true);

    const held = parseContribution(
      "customer",
      "rebuttal",
      JSON.stringify({ ...base, changed: "FALSE" }),
    );
    expect(held.ok, JSON.stringify(held)).toBe(true);
    if (held.ok) expect(held.value.changed).toBe(false);

    const nested = {
      ...base,
      fields: {
        adoptionScore: 42,
        changed: false,
        changeReason: "The opening recommendation still holds.",
      },
    };
    delete (nested as { changed?: unknown }).changed;
    delete (nested as { changeReason?: unknown }).changeReason;
    const fromFields = parseContribution("customer", "rebuttal", JSON.stringify(nested));
    expect(fromFields.ok, JSON.stringify(fromFields)).toBe(true);
    if (fromFields.ok) {
      expect(fromFields.value.changed).toBe(false);
      expect(fromFields.value.changeReason).toBe("The opening recommendation still holds.");
    }

    // No opening comparison is passed here, so there is nothing to derive the flag
    // from: the omission still rejects outright.
    const missing = { ...base };
    delete (missing as { changed?: unknown }).changed;
    const rejected = parseContribution("customer", "rebuttal", JSON.stringify(missing));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toMatch(/must state whether the recommendation changed/i);

    expect(parseContribution("customer", "rebuttal", JSON.stringify({ ...base, changed: "yes" })).ok).toBe(false);
    expect(parseContribution("customer", "rebuttal", JSON.stringify({ ...base, changed: 1 })).ok).toBe(false);
    expect(
      parseContribution(
        "customer",
        "rebuttal",
        JSON.stringify({ ...base, changeReason: "" }),
      ).ok,
    ).toBe(false);
  });

  describe("rebuttal changed-flag derivation", () => {
    const base = {
      summary: "The buyer still will not switch.",
      rationale: "Switching cost outweighs the call-booking gain.",
      assumptions: [{ statement: "Payment intent is untested.", grounding: "assumption" }],
      risks: ["The buyer may not switch."],
      positionLabel: "skeptical",
      changeReason: "The challenge confirmed switching friction.",
    };
    const opening = (score: number, positionLabel = "skeptical") => ({ positionLabel, score });
    const withScore = (score: number, positionLabel = "skeptical", extra: Record<string, unknown> = {}) => {
      const payload: Record<string, unknown> = { ...base, positionLabel, fields: { adoptionScore: score } };
      delete payload.changed;
      return { ...payload, ...extra };
    };

    it("derives changed true when the omitted flag's score moved against the opening", () => {
      const result = parseContribution(
        "customer",
        "rebuttal",
        JSON.stringify(withScore(55)),
        opening(42),
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.value.changed).toBe(true);
    });

    it("derives changed true when the omitted flag's position moved against the opening", () => {
      const result = parseContribution(
        "customer",
        "rebuttal",
        JSON.stringify(withScore(42, "receptive")),
        opening(42, "skeptical"),
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.value.changed).toBe(true);
    });

    it("derives changed false and does not require changeReason when score and position both hold", () => {
      const payload = withScore(42, "skeptical");
      delete (payload as { changeReason?: unknown }).changeReason;
      const result = parseContribution("customer", "rebuttal", JSON.stringify(payload), opening(42));
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) {
        expect(result.value.changed).toBe(false);
        expect(result.value.changeReason).toBeNull();
      }
    });

    it("rejects a derived true change with no changeReason, naming the reason rather than the flag", () => {
      const payload = withScore(55, "skeptical");
      delete (payload as { changeReason?: unknown }).changeReason;
      const result = parseContribution("customer", "rebuttal", JSON.stringify(payload), opening(42));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toMatch(/must explain why the recommendation changed/i);
        expect(result.error.message).not.toMatch(/must state whether the recommendation changed/i);
      }
    });

    it("passes a stated flag through unchanged instead of overriding it with the derived delta", () => {
      // Derivation only fills an omission. A stated flag that contradicts the
      // delta is passed through as-is here; the per-role guards (vc.ts,
      // competitor.ts) and the generic rebuttal guard in debate.ts are what
      // reject the contradiction, and their existing tests cover that.
      const result = parseContribution(
        "customer",
        "rebuttal",
        JSON.stringify({ ...withScore(55, "skeptical"), changed: false }),
        opening(42),
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.value.changed).toBe(false);
    });

    it("never derives a changeReason, even when the flag is supplied and changeReason is omitted", () => {
      const payload = { ...withScore(55, "skeptical"), changed: true };
      delete (payload as { changeReason?: unknown }).changeReason;
      const result = parseContribution("customer", "rebuttal", JSON.stringify(payload), opening(42));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toMatch(/must explain why the recommendation changed/i);
    });
  });

  it("requires a pivot direction only on a Chair pivot", () => {
    const base = {
      summary: "The committee should not fund the current wedge.",
      rationale: "The specialists disagree on the buyer.",
      assumptions: [{ statement: "A clinic buyer exists.", grounding: "unknown" }],
      risks: ["The wedge is too narrow."],
      positionLabel: "pivot",
      fields: {},
      decision: {
        verdict: "pivot",
        decisiveReasons: ["The current buyer will not pay."],
        disagreements: ["Engineer says it is buildable; Customer says it is unwanted."],
        unresolvedRisks: ["Willingness to pay is untested."],
        nextSteps: ["Interview ten clinic managers."],
      },
    };
    expect(parseContribution("chair", "verdict", JSON.stringify(base)).ok).toBe(false);
    const withDirection = parseContribution(
      "chair",
      "verdict",
      JSON.stringify({
        ...base,
        decision: { ...base.decision, pivotDirection: "Sell to the clinic, not the patient." },
      }),
    );
    expect(withDirection.ok).toBe(true);
    if (withDirection.ok) expect(withDirection.value.decision?.verdict).toBe("pivot");
  });
});

describe("deduction ledger", () => {
  it("prices a verified, supportsScore-true slot at the table price", () => {
    const envelope = ledgerEnvelope(["customer"], withSlot("customer", "unsupported_load_bearing_claim", "true"));
    const entries = computeLedgerEntries(envelope);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      targetRole: "customer",
      flawType: "unsupported_load_bearing_claim",
      points: FLAW_POINTS.unsupported_load_bearing_claim,
      supportsScore: true,
      source: "challenge",
    });
  });

  it("produces no entry for an unavailable slot", () => {
    const envelope = ledgerEnvelope([]);
    expect(computeLedgerEntries(envelope)).toHaveLength(0);
  });

  it("still records a supportsScore-false entry, priced at zero", () => {
    const envelope = ledgerEnvelope(["engineer"], withSlot("engineer", "tripwire", "false"));
    const entries = computeLedgerEntries(envelope);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetRole: "engineer", flawType: "tripwire", points: 0, supportsScore: false });
  });

  it("prices a contradiction only when it was stored as priceable, with a valid target and anchor", () => {
    // computeLedgerEntries trusts contradictionPriceable/contradictionTarget/contradictionAnchor
    // as already-verified by redTeam.ts's normalize() (a verified pair and a valid target are
    // enforced there — see redTeam.test.ts); this is testing its own consumption contract.
    const priced = ledgerEnvelope(["vc"], {
      contradictionStatus: "present",
      contradictionExplanation: "unavailable",
      contradictionTarget: "vc",
      contradictionAnchor: "the stated figure",
      contradictionSupportsScore: true,
      contradictionPriceable: true,
    });
    const entries = computeLedgerEntries(priced);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetRole: "vc", flawType: "verified_contradiction", source: "contradiction" });

    // Not priceable (e.g. the vocabulary check didn't confirm an opposition): no entry.
    const unpriceable = ledgerEnvelope([], {
      contradictionStatus: "present",
      contradictionTarget: "vc",
      contradictionAnchor: "the stated figure",
      contradictionSupportsScore: true,
      contradictionPriceable: false,
    });
    expect(computeLedgerEntries(unpriceable)).toHaveLength(0);

    // Priceable but the target isn't a recognizable specialist role: no entry.
    const badTarget = ledgerEnvelope([], {
      contradictionStatus: "present",
      contradictionTarget: "not-a-role",
      contradictionAnchor: "the stated figure",
      contradictionSupportsScore: true,
      contradictionPriceable: true,
    });
    expect(computeLedgerEntries(badTarget)).toHaveLength(0);
  });

  it("does not double-price a contradiction against the same role with a substantially overlapping anchor", () => {
    const envelope = ledgerEnvelope(["vc"], {
      ...withSlot("vc", "unsupported_load_bearing_claim", "true", "the total market is $50B"),
      contradictionStatus: "present",
      contradictionExplanation: "unavailable",
      contradictionTarget: "vc",
      contradictionAnchor: "the total market is $50B",
      contradictionSupportsScore: true,
      contradictionPriceable: true,
    });
    const entries = computeLedgerEntries(envelope);
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe("challenge");
  });

  it("caps cumulative deductions against one agent at the ledger cap", () => {
    const entries: LedgerEntry[] = [
      { id: "a", targetRole: "customer", flawType: "mislabeled_evidence", anchor: "a", points: 25, supportsScore: true, source: "challenge" },
      { id: "b", targetRole: "customer", flawType: "verified_contradiction", anchor: "b", points: 20, supportsScore: true, source: "contradiction" },
    ];
    expect(ledgerDeductionTotal(entries)).toBe(LEDGER_CAP);
    expect(boundedScore(60, entries)).toBe(60 - LEDGER_CAP);
  });

  it("restores a ledger entry's points only for a structurally valid resolution, and restores none for a malformed one", () => {
    const entry: LedgerEntry = {
      id: "customer:challenge",
      targetRole: "customer",
      flawType: "unsupported_load_bearing_claim",
      anchor: "the stated figure",
      points: 15,
      supportsScore: true,
      source: "challenge",
    };
    const correctedClaim: LedgerResolution = { entryId: entry.id, type: "corrected_claim", correctedClaim: "The corrected figure is sourced from the signed pilot." };
    const evidenceUpgrade: LedgerResolution = { entryId: entry.id, type: "evidence_upgrade", relabeledGrounding: "assumption" };
    const concededRescore: LedgerResolution = { entryId: entry.id, type: "conceded_rescore", claimWithdrawn: true };
    const malformedClaim: LedgerResolution = { entryId: entry.id, type: "corrected_claim", correctedClaim: "" };
    const malformedConcession: LedgerResolution = { entryId: entry.id, type: "conceded_rescore", claimWithdrawn: false };
    const malformedEvidence: LedgerResolution = { entryId: entry.id, type: "evidence_upgrade" };

    expect(isResolutionStructurallyValid(correctedClaim)).toBe(true);
    expect(isResolutionStructurallyValid(evidenceUpgrade)).toBe(true);
    expect(isResolutionStructurallyValid(concededRescore)).toBe(true);
    expect(isResolutionStructurallyValid(malformedClaim)).toBe(false);
    expect(isResolutionStructurallyValid(malformedConcession)).toBe(false);
    expect(isResolutionStructurallyValid(malformedEvidence)).toBe(false);

    for (const resolution of [correctedClaim, evidenceUpgrade, concededRescore]) {
      const matched = matchResolutions([entry], [resolution]);
      expect(matched.get(entry.id)?.recovered).toBe(true);
    }
    for (const resolution of [malformedClaim, malformedConcession, malformedEvidence]) {
      const matched = matchResolutions([entry], [resolution]);
      expect(matched.get(entry.id)?.recovered).toBe(false);
    }
    // A resolution naming an entry that doesn't exist is simply ignored.
    const stray = matchResolutions([entry], [{ entryId: "not-a-real-entry", type: "conceded_rescore", claimWithdrawn: true }]);
    expect(stray.size).toBe(0);
  });
});
