import { describe, expect, it } from "vitest";
import {
  COMPETITOR_HIGH_THREAT_CUTOFF,
  chairVerdictFromVcPosition,
  competitorChallengeAngle,
  isChairVerdict,
  isVcPosition,
  parseContribution,
} from "./contract";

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

describe("Competitor challenge cutoff", () => {
  it("defines the high-threat cutoff once, at 50", () => {
    expect(COMPETITOR_HIGH_THREAT_CUTOFF).toBe(50);
  });

  it("challenges a threatScore below the cutoff on its upside", () => {
    expect(competitorChallengeAngle(0)).toBe("upside");
    expect(competitorChallengeAngle(COMPETITOR_HIGH_THREAT_CUTOFF - 1)).toBe("upside");
  });

  it("challenges exactly 50 on how an incumbent copies or absorbs it", () => {
    expect(competitorChallengeAngle(50)).toBe("incumbent_response");
  });

  it("challenges a threatScore above the cutoff on incumbent response", () => {
    expect(competitorChallengeAngle(COMPETITOR_HIGH_THREAT_CUTOFF + 1)).toBe("incumbent_response");
    expect(competitorChallengeAngle(100)).toBe("incumbent_response");
  });
});
