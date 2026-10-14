import { describe, expect, it } from "vitest";
import { validateBrief } from "./brief";
import { createRoleRegistry } from "./contract";
import { createRun } from "./debate";
import {
  buildGenerationPrompt,
  createOpenAiClient,
  generateContribution,
  providerStatus,
  readProviderConfig,
  sharedRegistry,
  withRepairPrompt,
} from "./provider";
import { VC_INSTRUCTIONS } from "./vc";

function run() {
  const brief = validateBrief({
    idea: "Clinic intake copilot",
    problem: "Front desks lose hours to phone tag.",
    targetCustomer: "Independent clinic managers",
    solution: "An assistant that books from inbound calls.",
    businessModel: "Per-location monthly subscription",
  });
  if (!brief.ok) throw new Error("fixture");
  return createRun(brief.value);
}

describe("provider access", () => {
  it("requests a flat envelope and only the active role's scorecard", () => {
    const registry = createRoleRegistry({ vc: "Assess funding.", engineer: "Assess delivery.", red_team: "Review reasoning." });
    for (const role of ["vc", "engineer", "red_team"] as const) {
      const prompt = buildGenerationPrompt(run(), role, "assessment", registry);
      expect(prompt.ok).toBe(true);
      if (!prompt.ok) continue;
      expect(prompt.system).toContain("strings (never objects)");
      expect(prompt.system).toContain("flat object");
      if (role === "vc") expect(prompt.system).toContain("fields.investmentPosition matching positionLabel");
      else expect(prompt.system).not.toContain("VC assessments and rebuttals");
      if (role === "engineer") expect(prompt.system).toContain("fields.feasibilityScore");
      expect(prompt.system).not.toContain("Competitor assessments and rebuttals");
    }
  });

  it("reports missing credentials without inventing a debate", async () => {
    const status = providerStatus({});
    expect(status.configured).toBe(false);
    expect(status.message).toContain("Sample debates are not used");
    expect(readProviderConfig({}).ok).toBe(false);
    const generated = await generateContribution(
      run(),
      "vc",
      "assessment",
      createRoleRegistry({ vc: "Be strict about distribution." }),
      null,
    );
    expect(generated.ok).toBe(false);
    if (generated.ok) return;
    expect(generated.error.code).toBe("missing_credentials");
  });

  it("registers VC instructions and does not turn a provider failure into a sample card", async () => {
    const instructions = sharedRegistry.instructions("vc");
    expect(instructions).toBe(VC_INSTRUCTIONS);
    expect(instructions).toContain("marketSizeConcern");
    expect(instructions).toContain("defensibilityConcern");
    expect(instructions).toContain("rebuttal");
    expect(instructions).toContain("Founder response");
    const prompt = buildGenerationPrompt(run(), "vc", "assessment", sharedRegistry);
    expect(prompt.ok).toBe(true);
    if (!prompt.ok) return;
    expect(prompt.user).toContain("Clinic intake copilot");
    expect(prompt.system).not.toContain("Sample debate");
    const failed = await generateContribution(run(), "vc", "assessment", sharedRegistry, {
      complete: async () => {
        throw Object.assign(new Error("The AI provider returned an error."), {
          code: "provider_failure",
        });
      },
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error.code).toBe("provider_failure");
    expect(JSON.stringify(failed)).not.toContain("INVEST");
  });

  it("refuses an unregistered role instead of substituting sample text", () => {
    const prompt = buildGenerationPrompt(run(), "customer", "assessment", createRoleRegistry());
    expect(prompt.ok).toBe(false);
    if (prompt.ok) return;
    expect(prompt.error.code).toBe("role_not_configured");
  });

  it("sends the brief to the provider and does not echo the key", async () => {
    const seen: { authorization?: string; body?: string } = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seen.authorization = headers.get("authorization") ?? undefined;
      seen.body = String(init?.body);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "{\"summary\":\"ok\"}" } }] }),
        { status: 200 },
      );
    };
    const client = createOpenAiClient(
      { apiKey: "secret-key", baseUrl: "https://example.test/v1", model: "test-model" },
      fetchImpl,
    );
    const registry = createRoleRegistry({ engineer: "Judge build complexity." });
    const prompt = buildGenerationPrompt(run(), "engineer", "assessment", registry);
    expect(prompt.ok).toBe(true);
    if (!prompt.ok) return;
    const raw = await client.complete(prompt);
    expect(raw).toContain("summary");
    expect(seen.body).toContain("Clinic intake copilot");
    expect(seen.authorization).toBe("Bearer secret-key");
    expect(seen.body).not.toContain("secret-key");
  });

  it("adds the failure reason and rejected output without changing role instructions", async () => {
    let seen: { system: string; user: string } | undefined;
    const client = withRepairPrompt(
      {
        async complete(input) {
          seen = input;
          return "repaired";
        },
      },
      { reason: "threatScore must be an integer from 0 to 10.", raw: "RAW_REJECTED" },
    );
    await client.complete({ system: "ROLE INSTRUCTIONS stay put.", user: "Role: competitor\nStage: assessment" });
    expect(seen?.system).toBe("ROLE INSTRUCTIONS stay put.");
    expect(seen?.user).toContain("Role: competitor");
    expect(seen?.user).toContain("threatScore must be an integer from 0 to 10.");
    expect(seen?.user).toContain("RAW_REJECTED");
    expect(seen?.user).toContain("Fix ONLY the invalid items");
    expect(seen?.user).toContain("Preserve your analysis and scores");
  });

  it("preserves a bounded Gemini error message without exposing credentials", async () => {
    const client = createOpenAiClient(
      { apiKey: "secret-key", baseUrl: "https://example.test/v1", model: "test-model" },
      async () => new Response(
        JSON.stringify({ error: { message: "response_format json_object is unsupported; Bearer secret-key AIzaSensitive" } }),
        { status: 400 },
      ),
    );

    await expect(client.complete({ system: "system", user: "user" })).rejects.toMatchObject({
      code: "provider_failure",
      message: "The AI provider returned HTTP 400: response_format json_object is unsupported; Bearer [redacted] [redacted]",
    });
  });

  it("redacts an unlabelled echo of the configured API key", async () => {
    const client = createOpenAiClient(
      { apiKey: "secret-key", baseUrl: "https://example.test/v1", model: "test-model" },
      async () => new Response(
        JSON.stringify({ error: { message: "Provider diagnostic: secret-key was rejected. Echo: secret-key." } }),
        { status: 401 },
      ),
    );

    await expect(client.complete({ system: "system", user: "user" })).rejects.toMatchObject({
      code: "provider_failure",
      message: "The AI provider returned HTTP 401: Provider diagnostic: [redacted] was rejected. Echo: [redacted].",
    });
  });

  it("uses a status-only message for a non-JSON provider error", async () => {
    const client = createOpenAiClient(
      { apiKey: "secret-key", baseUrl: "https://example.test/v1", model: "test-model" },
      async () => new Response("upstream failure", { status: 503 }),
    );

    await expect(client.complete({ system: "system", user: "user" })).rejects.toMatchObject({
      code: "provider_failure",
      message: "The AI provider returned HTTP 503.",
    });
  });
});
