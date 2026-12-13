import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateBrief, type IdeaBrief } from "./brief";
import { competitorChallengeAngle, createRoleRegistry, SPECIALIST_ROLES, type SpecialistRole } from "./contract";
import type { ModelClient } from "./provider";
import { generateRedTeamReview, registerRedTeamAgent, type AssessmentSource } from "./redTeam";
import { TEST_BRIEFS } from "./fixtures";

type BriefName = keyof typeof TEST_BRIEFS;

type Case = {
  sources: Record<SpecialistRole, { text: string; label: string; score: number; decision: string }>;
  counterCases: Record<SpecialistRole, string>;
  questions: Record<SpecialistRole, string>;
  biggestRisk: SpecialistRole;
};

const CASES: Record<BriefName, Case> = {
  "DentFill AI": {
    sources: {
      vc: { text: "Three paid practices at $249 a month show a real wedge into dental scheduling.", label: "MAYBE", score: 68, decision: "Three paid practices at $249 a month show a real wedge" },
      customer: { text: "Office managers will keep paying because filled chair-hours are revenue they already count.", label: "warm", score: 74, decision: "Office managers will keep paying because filled chair-hours are revenue" },
      competitor: { text: "Practice-management vendors can add waitlist texting to the schedule they already own.", label: "CROWDED", score: 72, decision: "Practice-management vendors can add waitlist texting" },
      engineer: { text: "Reading the practice-management schedule and sending texts is buildable in weeks.", label: "buildable", score: 80, decision: "Reading the practice-management schedule and sending texts is buildable" },
    },
    counterCases: {
      vc: "A practice with two chairs fills most cancellations from a sticky-note list, so the reachable market is the larger offices and the wedge stays small.",
      customer: "An office manager who fills the slot by phone in ten minutes sees the $249 fee as a cost against a problem the front desk already absorbs.",
      competitor: "The practice-management vendor already sends appointment reminders, so it adds a waitlist text to the same screen and every practice gets it in its existing contract.",
      engineer: "Each practice-management system exposes the schedule differently, so the first integration covers one vendor and the next practices wait on a new connector.",
    },
    questions: {
      vc: "How many practices outside the trial fill fewer than half their cancellations today?",
      customer: "Which of the three paid practices renewed after its first month?",
      competitor: "What stops the practice-management vendor from shipping waitlist texts itself?",
      engineer: "How many practice-management systems does the current build read from?",
    },
    biggestRisk: "competitor",
  },
  SyllabusSync: {
    sources: {
      vc: { text: "Students are a large market, and the survey shows a willing segment.", label: "MAYBE", score: 45, decision: "the survey shows a willing segment" },
      customer: { text: "In the survey 48 students said they would pay $4.99 a month, so demand is real.", label: "warm", score: 70, decision: "48 students said they would pay $4.99 a month" },
      competitor: { text: "Learning-management systems already show due dates, so this is a feature.", label: "COPYABLE_FEATURE", score: 35, decision: "Learning-management systems already show due dates" },
      engineer: { text: "Extracting dates from a syllabus PDF and writing calendar events is straightforward.", label: "buildable", score: 78, decision: "Extracting dates from a syllabus PDF and writing calendar events is straightforward" },
    },
    counterCases: {
      vc: "Students churn every term and pay from discretionary money, so a survey of one campus says little about a fundable recurring market across universities.",
      customer: "A student who says yes on a survey has no checkout to abandon, so the 48 answers measure politeness toward the founder rather than a purchase, and none has paid.",
      competitor: "Students who sync every course into one calendar would rely on SyllabusSync over each course page, which gives the startup the cross-course view no single learning-management system has.",
      engineer: "Syllabi bury dates in prose, tables and scanned images, so extraction errors land in a student's calendar and one missed exam ends trust in the product.",
    },
    questions: {
      vc: "How many campuses beyond the first would supply the same survey result?",
      customer: "Which student has paid, rather than said they would pay?",
      competitor: "What cross-course data could the startup own that no learning-management system sees?",
      engineer: "What share of real syllabi parse without a manual correction?",
    },
    biggestRisk: "customer",
  },
  StockSignal: {
    sources: {
      vc: { text: "Independent pharmacies lose refill revenue to stockouts, so the pain is budgeted.", label: "MAYBE", score: 60, decision: "Independent pharmacies lose refill revenue to stockouts" },
      customer: { text: "Owner-pharmacists would approve drafted reorders because a stockout sends patients to chains.", label: "warm", score: 66, decision: "Owner-pharmacists would approve drafted reorders" },
      competitor: { text: "Wholesalers could add forecasting to their ordering portals.", label: "WATCH", score: 50, decision: "Wholesalers could add forecasting to their ordering portals" },
      engineer: { text: "Forecasting from dispensing history needs clean data from each pharmacy system.", label: "uncertain", score: 55, decision: "Forecasting from dispensing history needs clean data" },
    },
    counterCases: {
      vc: "A pharmacy that already reorders daily from its wholesaler sees few true stockouts, so the revenue at risk is a handful of refills a month, not a budget line.",
      customer: "An owner-pharmacist who trusts their own reorder instinct will ignore a forecast that misses once, so the drafted reorder becomes noise in a busy queue.",
      competitor: "The wholesaler already sees every order the pharmacy places, so it adds a stockout warning to its portal and the pharmacy never needs a second subscription.",
      engineer: "Dispensing exports differ across pharmacy systems and carry gaps from manual overrides, so the forecast is wrong exactly when demand spikes.",
    },
    questions: {
      vc: "How many refills a month does a typical pharmacy lose to stockouts?",
      customer: "Which pharmacist has approved a drafted reorder without editing it?",
      competitor: "What does StockSignal see that the wholesaler's order history does not?",
      engineer: "How many pharmacy systems produce exports clean enough to forecast from?",
    },
    biggestRisk: "competitor",
  },
  VetRecap: {
    sources: {
      vc: { text: "Veterinary clinics spend hours on visit notes, and a scribe saves billable time.", label: "MAYBE", score: 58, decision: "a scribe saves billable time" },
      customer: { text: "Veterinarians would adopt a scribe that writes the record during the visit.", label: "warm", score: 62, decision: "Veterinarians would adopt a scribe that writes the record during the visit" },
      competitor: { text: "Practice software vendors are slow, so this scribe has room before they respond.", label: "WATCH", score: 49, decision: "Practice software vendors are slow" },
      engineer: { text: "Transcription and note templates are buildable with existing speech models.", label: "buildable", score: 76, decision: "Transcription and note templates are buildable with existing speech models" },
    },
    counterCases: {
      vc: "Clinic owners already pay a technician to finish notes after hours, so the saved time does not convert into revenue unless the vet sees more patients.",
      customer: "A vet who has to correct species names and drug doses in every draft stops trusting the scribe and goes back to typing the record.",
      competitor: "Clinics that let VetRecap write every record would hold a structured visit history across practice systems, which the slow vendors cannot match.",
      engineer: "Exam rooms are loud with animals and owners, so transcription errors in drug doses create a record-keeping risk the clinic must review by hand.",
    },
    questions: {
      vc: "How many more patients a day does a vet see with the scribe?",
      customer: "How many drafts did a vet accept without edits during the trial?",
      competitor: "What visit history could VetRecap hold that the practice software never captures?",
      engineer: "What is the dose-transcription error rate in a real exam room?",
    },
    biggestRisk: "customer",
  },
};

function registry() {
  const stored = createRoleRegistry();
  registerRedTeamAgent(stored);
  return stored;
}

function assessments(name: BriefName): AssessmentSource[] {
  return SPECIALIST_ROLES.map((role) => {
    const source = CASES[name].sources[role];
    return { id: `${role}-${name}`, role, text: source.text, positionLabel: source.label, score: source.score };
  });
}

function reply(name: BriefName, edit: (fields: Record<string, unknown>) => void = () => {}): string {
  const item = CASES[name];
  const fields: Record<string, unknown> = {
    challengeStatus: SPECIALIST_ROLES.map(() => "substantive"),
    challengeTarget: [...SPECIALIST_ROLES],
    challengeSource: SPECIALIST_ROLES.map((role) => `${role}-${name}`),
    challengeDecision: SPECIALIST_ROLES.map((role) => item.sources[role].decision),
    challengeCounterCase: SPECIALIST_ROLES.map((role) => item.counterCases[role]),
    challengeEvidence: SPECIALIST_ROLES.map(() => "assumption"),
    challengeEvidenceNote: SPECIALIST_ROLES.map(() => "none"),
    challengeQuestion: SPECIALIST_ROLES.map((role) => item.questions[role]),
    challengeUnavailable: SPECIALIST_ROLES.map(() => "unavailable"),
    competitorAngle: competitorChallengeAngle(item.sources.competitor.score),
    biggestRiskTarget: item.biggestRisk,
    biggestRiskDecision: item.sources[item.biggestRisk].decision,
    biggestRiskWhy: "Every other decision depends on this one holding, and the brief does not show that it does.",
    missingAssessments: [],
    reviewComplete: true,
  };
  edit(fields);
  return JSON.stringify({
    summary: `Each ${name} specialist decision rests on an untested assumption.`,
    rationale: "The card replaces this rationale.",
    assumptions: [{ statement: "Specialist claims beyond the brief remain assumptions.", grounding: "assumption" }],
    risks: ["A confident decision can hide an untested assumption."],
    positionLabel: "challenge",
    fields,
  });
}

async function review(name: BriefName, raw: string) {
  const brief: IdeaBrief = TEST_BRIEFS[name];
  const prompts: string[] = [];
  const client: ModelClient = { async complete({ user }) { prompts.push(user); return raw; } };
  const result = await generateRedTeamReview(
    { brief, assessments: assessments(name), ...(brief.founderEvidence ? { founderDefense: brief.founderEvidence } : {}) },
    client,
    registry(),
  );
  return { result, prompt: prompts[0] ?? "" };
}

function storedFields(raw: string): Record<string, unknown> {
  return (JSON.parse(raw) as { fields: Record<string, unknown> }).fields;
}

describe("invented fixture briefs", () => {
  const names = Object.keys(TEST_BRIEFS) as BriefName[];

  it("covers the four test companies, each with problem, customer, product, pricing and traction", () => {
    expect(names).toEqual(["DentFill AI", "SyllabusSync", "StockSignal", "VetRecap"]);
    for (const name of names) {
      const brief = TEST_BRIEFS[name];
      expect(validateBrief(brief).ok, name).toBe(true);
      for (const key of ["problem", "targetCustomer", "solution", "businessModel", "traction"] as const) {
        expect(brief[key].trim().length, `${name} ${key}`).toBeGreaterThan(20);
      }
      expect(brief.businessModel, name).toMatch(/\$\d/);
    }
    expect(TEST_BRIEFS.SyllabusSync.traction).toContain("said they would pay");
    expect(TEST_BRIEFS.SyllabusSync.traction).toMatch(/nobody has paid/i);
  });

  for (const name of Object.keys(CASES) as BriefName[]) {
    it(`${name}: one challenge per specialist names the target, quotes the decision and score, and adds one biggest risk`, async () => {
      const { result, prompt } = await review(name, reply(name));
      expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
      if (!result.ok) return;
      const fields = storedFields(result.raw);
      expect(fields.challengeTarget).toEqual([...SPECIALIST_ROLES]);
      expect(fields.challengeStatus).toEqual(SPECIALIST_ROLES.map(() => "substantive"));
      expect(fields.challengeScore).toEqual(SPECIALIST_ROLES.map((role) => `${CASES[name].sources[role].score}/100`));
      expect(fields.questions).toEqual(SPECIALIST_ROLES.map((role) => CASES[name].questions[role]));
      expect(fields.biggestRiskTarget).toBe(CASES[name].biggestRisk);
      for (const [index, role] of SPECIALIST_ROLES.entries()) {
        expect(result.presentation).toContain(`CHALLENGE ${index + 1}`);
        expect(result.presentation).toContain(CASES[name].sources[role].decision);
      }
      expect(result.presentation).toContain("BIGGEST RISK");
      expect(prompt).toContain(`competitorAngle must be "${competitorChallengeAngle(CASES[name].sources.competitor.score)}"`);
    });
  }

  it("SyllabusSync: the Customer challenge targets 'said they would pay' and cannot call it supported evidence", async () => {
    const { result } = await review("SyllabusSync", reply("SyllabusSync"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fields = storedFields(result.raw);
    const slot = (fields.challengeTarget as string[]).indexOf("customer");
    expect((fields.challengeDecision as string[])[slot]).toContain("said they would pay");
    expect((fields.challengeScore as string[])[slot]).toBe("70/100");

    const grounded = await review("SyllabusSync", reply("SyllabusSync", (values) => {
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The brief records that nobody has paid yet and there is no checkout.";
    }));
    expect(grounded.result.ok, grounded.result.ok ? "" : grounded.result.error.message).toBe(true);

    const intentAsPayment = await review("SyllabusSync", reply("SyllabusSync", (values) => {
      (values.challengeCounterCase as string[])[1] =
        "Because 48 students said they would pay, demand is settled and the real risk is churn after the first term, not conversion.";
      (values.challengeEvidence as string[])[1] = "supported_evidence";
      (values.challengeEvidenceNote as string[])[1] = "The campus survey; nobody has paid yet.";
    }));
    expect(intentAsPayment.result.ok).toBe(false);
    if (!intentAsPayment.result.ok) expect(intentAsPayment.result.error.message).toMatch(/intention to pay/i);
  });

  it("matches the Competitor challenge to the score direction on both sides of the cutoff and at exactly 50", async () => {
    const expected: Record<BriefName, "incumbent_response" | "upside"> = {
      "DentFill AI": "incumbent_response",
      SyllabusSync: "upside",
      StockSignal: "incumbent_response",
      VetRecap: "upside",
    };
    const wording = { incumbent_response: "how an incumbent copies", upside: "why the startup could actually hurt incumbents" };
    expect(CASES.StockSignal.sources.competitor.score).toBe(50);
    expect(CASES.VetRecap.sources.competitor.score).toBe(49);
    for (const name of Object.keys(CASES) as BriefName[]) {
      const wrong = expected[name] === "upside" ? "incumbent_response" : "upside";
      const { result } = await review(name, reply(name, (values) => { values.competitorAngle = wrong; }));
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.error.message, name).toContain(wording[expected[name]]);
      expect(competitorChallengeAngle(CASES[name].sources.competitor.score), name).toBe(expected[name]);
    }
  });
});

describe("fixture isolation", () => {
  it("no production source file imports the invented fixtures", () => {
    const root = __dirname;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "fixtures") walk(path);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
        if (/from\s+["'][^"']*fixtures/.test(readFileSync(path, "utf8"))) offenders.push(path);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it("every fixture file opens by marking itself as invented data", () => {
    const dir = join(__dirname, "fixtures");
    for (const file of readdirSync(dir)) {
      expect(readFileSync(join(dir, file), "utf8").startsWith("// INVENTED FIXTURE DATA."), file).toBe(true);
    }
  });
});
