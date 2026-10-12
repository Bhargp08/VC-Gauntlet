import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { handleDebateApi, inspectRun, storeRun } from "./server";
import type { DebateRun } from "./debate";

const savedKey = process.env.OPENAI_API_KEY;
afterEach(() => { process.env.OPENAI_API_KEY = savedKey; });

async function call(url: string, payload: unknown) {
  const req = Object.assign(Readable.from([JSON.stringify(payload)]), { url, method: "POST" });
  let text = "";
  const res = { statusCode: 200, setHeader() {}, end(value: string) { text = value; } };
  await handleDebateApi(req as never, res as never);
  return { status: res.statusCode, body: JSON.parse(text) as { run?: { failure?: { code: string }; lock?: unknown }; error?: string } };
}

describe("debate API recovery", () => {
  it("persists a retryable failure when provider configuration is missing", async () => {
    delete process.env.OPENAI_API_KEY;
    const started = await call("/api/debate/start", { brief: { idea: "Clinic intake", problem: "Phone tag", targetCustomer: "Clinic managers", solution: "Booking assistant", businessModel: "Monthly subscription" } });
    const runId = started.body.run && (started.body.run as { id: string }).id;
    const failed = await call("/api/debate/advance", { runId });
    expect(failed.status).toBe(503);
    expect(failed.body.run?.failure?.code).toBe("missing_credentials");
    expect(failed.body.run?.lock).toBeNull();
  });

  it("does not record a sample critique when Red Team output is invalid", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "https://example.test/v1";
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), { status: 200 });
    try {
      const roles = ["vc", "customer", "competitor", "engineer"];
      storeRun({
        id: "challenge-ready",
        brief: {
          idea: "Clinic intake",
          problem: "Phone tag wastes time",
          targetCustomer: "Clinic managers",
          solution: "Booking assistant",
          businessModel: "Monthly subscription",
          traction: "",
          founderEvidence: "",
        },
        phase: "challenge",
        lock: null,
        failure: null,
        verdictRequested: false,
        messages: roles.map((speaker) => ({
          id: `${speaker}-opening`,
          speaker,
          stage: "assessment",
          body: `${speaker} says demand is unproven.`,
          createdAt: "1970-01-01T00:00:00.000Z",
          envelope: {
            schemaVersion: 1,
            role: speaker,
            stage: "assessment",
            summary: `${speaker} says demand is unproven.`,
            rationale: "From the brief.",
            assumptions: [],
            risks: ["unproven"],
            positionLabel: speaker === "vc" ? "MAYBE" : "unsure",
            changed: null,
            changeReason: null,
            fields: {},
            decision: null,
            vc: null,
          },
        })),
      } as unknown as DebateRun);
      const failed = await call("/api/debate/advance", { runId: "challenge-ready" });
      expect(failed.status).toBe(502);
      expect(failed.body.run?.failure?.code).toBe("invalid_response");
      expect(JSON.stringify(failed.body)).not.toContain("RED TEAM SUMMARY:");
    } finally {
      globalThis.fetch = original;
      delete process.env.OPENAI_BASE_URL;
    }
  });

  it("uses the stored verdict-phase run for the first Chair generation", async () => {
    delete process.env.OPENAI_API_KEY;
    const id = "ready-for-verdict";
    const roles = ["vc", "customer", "competitor", "engineer"];
    const messages = [
      ...roles.map((speaker) => ({ id: `${speaker}-opening`, speaker, stage: "assessment", body: "opening", envelope: {} })),
      { id: "red-team", speaker: "red_team", stage: "challenge", body: "challenge", envelope: {} },
      ...roles.map((speaker) => ({ id: `${speaker}-rebuttal`, speaker, stage: "rebuttal", body: "rebuttal", envelope: {} })),
    ];
    storeRun({ id, brief: { idea: "Clinic intake", problem: "Phone tag", targetCustomer: "Clinic managers", solution: "Booking assistant", businessModel: "Monthly subscription", traction: "", founderEvidence: "" }, messages, phase: "founder", lock: null, failure: null, verdictRequested: false } as unknown as DebateRun);
    const failed = await call("/api/debate/verdict", { runId: id });
    expect(failed.status).toBe(503);
    expect((failed.body.run as { phase?: string }).phase).toBe("verdict");
    expect(failed.body.run?.failure?.code).toBe("missing_credentials");
  });
});

const clinic = {
  idea: "Clinic intake",
  problem: "Phone tag",
  targetCustomer: "Clinic managers",
  solution: "Booking assistant",
  businessModel: "Monthly subscription",
  traction: "",
  founderEvidence: "",
};

function competitorReady(id: string): DebateRun {
  return {
    id,
    brief: clinic,
    phase: "assessments",
    lock: null,
    failure: null,
    verdictRequested: false,
    messages: ["vc", "customer"].map((speaker) => ({
      id: `${id}-${speaker}`,
      speaker,
      stage: "assessment" as const,
      body: `${speaker} opening`,
      createdAt: "1970-01-01T00:00:00.000Z",
      envelope: {
        schemaVersion: 1 as const,
        role: speaker,
        stage: "assessment" as const,
        summary: `${speaker} opening`,
        rationale: "From the brief.",
        assumptions: [],
        risks: ["unproven"],
        positionLabel: speaker === "vc" ? "MAYBE" : "unsure",
        changed: null,
        changeReason: null,
        fields: {},
        decision: null,
        vc: null,
      },
    })),
  } as unknown as DebateRun;
}

function validCompetitor() {
  return JSON.stringify({
    summary: "Stance COPYABLE_FEATURE at 2.",
    rationale: "The attack follows from who already owns the clinic workflow.",
    assumptions: [{ statement: "Scheduling incumbents already sit in this workflow.", grounding: "assumption" }],
    risks: ["The incumbent can ship the same step."],
    positionLabel: "COPYABLE_FEATURE",
    fields: {
      threatScore: 2,
      stance: "COPYABLE_FEATURE",
      incumbent: "Scheduling incumbents",
      crushPlan: "I would copy the booking feature and bundle it free.",
      weakMoat: "No proprietary clinic data and no workflow lock-in.",
      copyabilityRisk: "A larger vendor can recreate the core feature in a sprint.",
      distributionDisadvantage: "The incumbent already owns the clinic relationship.",
      dangerousMove: "Exclusive outcome data from clinics the incumbent cannot see.",
      founderQuestion: "What do you still own if the incumbent bundles this?",
      verdict: "Without a captive clinic network, this is a feature, not a company.",
    },
  });
}

describe("malformed turn repair", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_BASE_URL;
  });

  async function advance(id: string) {
    const req = Object.assign(Readable.from([JSON.stringify({ runId: id })]), { url: "/api/debate/advance", method: "POST" });
    let text = "";
    const res = { statusCode: 200, setHeader() {}, end(value: string) { text = value; } };
    await handleDebateApi(req as never, res as never);
    return { status: res.statusCode, body: JSON.parse(text) as { run?: DebateRun; error?: string } };
  }

  function stub(replies: string[]) {
    const systems: string[] = [];
    const users: string[] = [];
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "https://example.test/v1";
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      systems.push(body.messages[0].content);
      users.push(body.messages[1].content);
      const content = replies[Math.min(users.length - 1, replies.length - 1)];
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    };
    return { systems, users };
  }

  it("repairs one invalid Competitor response and records exactly one contribution", async () => {
    const id = "competitor-repair";
    storeRun(competitorReady(id));
    const seen = stub([`not-json REJECTED_RAW_ALPHA`, validCompetitor()]);
    const done = await advance(id);
    const competitors = done.body.run?.messages.filter((message) => message.speaker === "competitor") ?? [];
    expect(done.status, done.body.error).toBe(200);
    expect(seen.users).toHaveLength(2);
    expect(seen.systems[1]).toBe(seen.systems[0]);
    expect(seen.systems[1]).not.toContain("REJECTED_RAW_ALPHA");
    expect(seen.users[1]).toContain("The model response was not valid JSON.");
    expect(seen.users[1]).toContain("REJECTED_RAW_ALPHA");
    expect(seen.users[1]).toContain("Fix ONLY the invalid items");
    expect(seen.users[1]).toContain("Preserve your analysis and scores");
    expect(competitors).toHaveLength(1);
    expect(competitors[0]?.stage).toBe("assessment");
    expect(done.body.run?.phase).toBe("assessments");
    expect(done.body.run?.messages.map((message) => message.speaker)).toEqual(["vc", "customer", "competitor"]);
    expect(JSON.stringify(done.body)).not.toContain("REJECTED_RAW_ALPHA");
    expect(inspectRun(id)?.debug).toBeUndefined();
  });

  it("fails after a second invalid response and keeps the parser reason server-side", async () => {
    const id = "competitor-double-invalid";
    storeRun(competitorReady(id));
    const seen = stub([`not-json REJECTED_RAW_ALPHA`, "[]"]);
    const failed = await advance(id);
    expect(failed.status).toBe(502);
    expect(seen.users).toHaveLength(2);
    expect(failed.body.run?.failure?.code).toBe("invalid_response");
    expect(failed.body.run?.failure?.message).toBe("The model response must be a JSON object.");
    expect(failed.body.run?.messages.filter((message) => message.speaker === "competitor")).toHaveLength(0);
    expect(failed.body.run?.phase).toBe("assessments");
    expect(JSON.stringify(failed.body)).not.toContain("REJECTED_RAW_ALPHA");
    const stored = inspectRun(id);
    expect(stored?.failure?.message).toBe("The model response must be a JSON object.");
    expect(stored?.debug?.rejections).toEqual([
      {
        role: "competitor",
        stage: "assessment",
        reason: "The model response was not valid JSON.",
        raw: "not-json REJECTED_RAW_ALPHA",
      },
      {
        role: "competitor",
        stage: "assessment",
        reason: "The model response must be a JSON object.",
        raw: "[]",
      },
    ]);
  });

  it("does not repair a provider failure", async () => {
    const id = "competitor-provider-failure";
    storeRun(competitorReady(id));
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "https://example.test/v1";
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response("no", { status: 503 });
    };
    const failed = await advance(id);
    expect(calls).toBe(1);
    expect(failed.status).toBe(502);
    expect(failed.body.run?.failure?.code).toBe("provider_failure");
    expect(inspectRun(id)?.debug).toBeUndefined();
    expect(failed.body.run?.messages.filter((message) => message.speaker === "competitor")).toHaveLength(0);
  });
});
