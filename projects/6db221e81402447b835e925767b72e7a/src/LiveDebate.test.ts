// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsolePages } from "./ConsolePages";
import { LiveDebate } from "./LiveDebate";
import { RootApp } from "./RootApp";
import { demoRun, toCommitteeView } from "./committee-view";
import { SPECIALIST_SCORE_SPECS, type SpecialistRole } from "./contract";
import type { DebateRun } from "./debate";

let container: HTMLDivElement;
let root: Root;
const openingMessages = demoRun.messages.filter((message) => message.stage === "assessment");
const runAt = (phase: DebateRun["phase"], messages = openingMessages): DebateRun => ({ ...demoRun, id: "live-test", phase, messages });
const text = () => container.textContent ?? "";
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name)!;
async function click(element: HTMLElement) { await act(async () => element.click()); }
async function renderPages(run: DebateRun) { await act(async () => root.render(createElement(ConsolePages, { run }))); }
async function enter(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function start() {
  for (const [field, value] of Object.entries(demoRun.brief)) {
    await enter(container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${field}"]`)!, value);
  }
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState({}, "", "/");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ configured: false, message: "Test provider unavailable" }) }));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Console pages", () => {
  it("renders four opening-only quadrants even when the run is complete", async () => {
    await renderPages(demoRun);
    const page = container.querySelector<HTMLElement>("#openings-page")!;
    expect(page.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>("#changes-page")!.hidden).toBe(true);
    const quadrants = page.querySelectorAll(".opening-quadrant");
    expect(quadrants).toHaveLength(4);
    for (const [index, agent] of toCommitteeView(demoRun).specialists.entries()) {
      expect(quadrants[index].textContent).toContain(`${agent.initialScore}/${SPECIALIST_SCORE_SPECS[agent.id as SpecialistRole].max}`);
      expect(quadrants[index].textContent).toContain(agent.initialPosition);
      expect(quadrants[index].textContent).not.toContain(agent.reason);
    }
    expect(page.textContent).not.toContain("initial market is narrower");
    expect(page.textContent).not.toContain("The pain is real");
  });

  it("distinguishes pending openings from missing scores", async () => {
    const noScore = structuredClone(openingMessages[1]);
    delete noScore.envelope!.fields.adoptionScore;
    await renderPages(runAt("assessments", [noScore]));
    const quadrants = container.querySelectorAll(".opening-quadrant");
    expect(quadrants[0].textContent).toContain("Pending");
    expect(quadrants[1].textContent).toContain("Score unavailable");
    expect(quadrants[1].textContent).toContain("INTERESTED");
  });

  it("unlocks on the first rebuttal and auto-advances once when the stage finishes", async () => {
    await renderPages(runAt("challenge"));
    expect(button("Score changes").disabled).toBe(true);
    const messages = [...openingMessages, ...demoRun.messages.filter((message) => message.stage === "challenge"), demoRun.messages.find((message) => message.id === "b1")!];
    await renderPages(runAt("rebuttals", messages));
    expect(button("Score changes").disabled).toBe(false);
    expect(button("Openings").getAttribute("aria-pressed")).toBe("true");
    await click(button("Score changes"));
    await click(button("Openings"));
    await renderPages(runAt("founder", messages));
    expect(button("Score changes").getAttribute("aria-pressed")).toBe("true");
    await click(button("Openings"));
    await renderPages(runAt("verdict", messages));
    await renderPages(runAt("complete", messages));
    expect(button("Openings").getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the clicked specialist section with scores, reasoning, targeted challenge and response", async () => {
    await renderPages(demoRun);
    await click(button("Score changes"));
    expect(container.querySelectorAll(".specialist-node")).toHaveLength(4);
    expect(container.querySelectorAll(".specialist-change")).toHaveLength(4);
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show Customer score change"]')!);
    const section = container.querySelector<HTMLElement>("#change-customer")!;
    expect(section.hidden).toBe(false);
    expect(section.querySelector(".score-move")?.textContent).toContain("80 → 60");
    expect(section.textContent).toContain("Urgency depends on a concrete audit deadline.");
    expect(section.textContent).toContain("Interest before an audit is not willingness to pay.");
    expect(section.textContent).toContain("The proof is strongest when tied to a scheduled compliance event.");
    expect(container.querySelector<HTMLElement>("#change-vc")!.hidden).toBe(true);
  });

  it("shows an unchallenged Engineer rebuttal and uses rationale when changeReason is missing", async () => {
    const engineer = structuredClone(demoRun.messages.find((message) => message.speaker === "engineer")!);
    engineer.id = "engineer-rebuttal"; engineer.stage = "rebuttal";
    engineer.envelope!.stage = "rebuttal"; engineer.envelope!.changeReason = null;
    engineer.envelope!.rationale = "Connector scope keeps delivery feasible.";
    engineer.envelope!.summary = "An unchallenged Engineer still answers.";
    const withoutExistingRebuttal = demoRun.messages.filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"));
    const run = runAt("founder", [...withoutExistingRebuttal, engineer]);
    await renderPages(run); await click(button("Score changes"));
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show Engineer score change"]')!);
    const section = container.querySelector<HTMLElement>("#change-engineer")!;
    expect(section.textContent).toContain("No targeted Red Team challenge recorded.");
    expect(section.textContent).toContain("An unchallenged Engineer still answers.");
    expect(section.textContent).toContain("Connector scope keeps delivery feasible.");
  });

  it("reads the current contract maximum for labels and bar geometry", async () => {
    // Simulate the normalized contract arriving without changing the adapter or UI.
    const specs = SPECIALIST_SCORE_SPECS as unknown as Record<SpecialistRole, { field: string; max: number }>;
    const oldMax = specs.customer.max;
    try {
      specs.customer.max = 100;
      const run = structuredClone(demoRun);
      run.messages.find((message) => message.id === "a2")!.envelope!.fields.adoptionScore = 80;
      run.messages.find((message) => message.id === "b2")!.envelope!.fields.adoptionScore = 60;
      await renderPages(run);
      expect(container.querySelector('[aria-label="Customer opening"]')!.textContent).toContain("80/100");
      expect(toCommitteeView(run).specialists.find((agent) => agent.id === "customer")!.scale).toBe(100);
      const bars = container.querySelectorAll<HTMLElement>(".graph-row")[1].querySelectorAll<HTMLElement>("i b");
      expect(bars[0].style.width).toBe("80%");
      expect(bars[1].style.width).toBe("60%");
    } finally { specs.customer.max = oldMax; }
  });

  it("keeps the Chair under score changes and retains chat drafts across page switches", async () => {
    await renderPages(demoRun);
    expect(container.querySelector("#changes-page .chair-verdict")!.textContent).toContain("Chair verdict: pivot");
    await click(button("Score changes"));
    const question = container.querySelector<HTMLTextAreaElement>("#chair-question")!;
    await enter(question, "What evidence would change this verdict?");
    await click(button("Openings")); await click(button("Score changes"));
    expect(container.querySelector<HTMLTextAreaElement>("#chair-question")!.value).toBe(question.value);
  });
});

describe("Console API controls and URL entries", () => {
  it("retains live generation, retry, founder recovery, verdict and reset below the pages", async () => {
    const founder = runAt("founder", demoRun.messages.filter((message) => message.stage !== "verdict"));
    const failed: DebateRun = { ...founder, failure: { code: "provider_failure", role: "customer", phase: "founder", message: "Provider failed" } };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (path) => {
      if (path === "/api/provider-status") return { ok: true, json: async () => ({ message: "Test fixture" }) } as Response;
      if (path === "/api/debate/start") return { ok: true, json: async () => ({ run: runAt("assessments") }) } as Response;
      if (path === "/api/debate/advance") return { ok: true, json: async () => ({ run: founder }) } as Response;
      if (path === "/api/debate/founder") return { ok: false, json: async () => ({ run: failed, error: "Provider failed" }) } as Response;
      return { ok: true, json: async () => ({ run: { ...demoRun, id: "live-test" } }) } as Response;
    });
    await act(async () => root.render(createElement(LiveDebate)));
    await start();
    expect(container.querySelector(".console-controls")!.contains(button("Generate next contribution"))).toBe(true);
    await click(button("Generate next contribution"));
    expect(button("Score changes").getAttribute("aria-pressed")).toBe("true");
    await enter(container.querySelector<HTMLTextAreaElement>("#founder-question")!, "We have signed pilots.");
    await click(button("Add to discussion"));
    expect(container.querySelector<HTMLTextAreaElement>("#founder-question")).toBeNull();
    await click(button("Retry Customer contribution"));
    expect(container.querySelector<HTMLTextAreaElement>("#founder-question")!.value).toBe("");
    await click(button("Request verdict"));
    expect(container.querySelector("#changes-page .verdict-chat")).not.toBeNull();
    expect(fetchMock.mock.calls.map(([path]) => path)).toContain("/api/debate/verdict");
    const founderCall = fetchMock.mock.calls.find(([path]) => path === "/api/debate/founder")!;
    expect(JSON.parse(String(founderCall[1]?.body))).toEqual({ runId: "live-test", founderMessage: "We have signed pilots." });
    await click(button("New idea"));
    expect(button("Start live debate")).toBeDefined();
    expect(container.querySelector(".console-pages")).toBeNull();
  });

  it.each(["live", "console"])("opens the live Console directly at ?mode=%s without experience links", async (mode) => {
    window.history.replaceState({}, "", `/?mode=${mode}`);
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("Start a live debate");
    expect(container.querySelectorAll(".app-modes a")).toHaveLength(0);
  });

  it("opens the live Console at / by default, with no experience links", async () => {
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("Start a live debate");
    expect(container.querySelectorAll(".app-modes a")).toHaveLength(0);
  });

  it("opens the Committee live at ?mode=committee and hides the two hero controls", async () => {
    window.history.replaceState({}, "", "/?mode=committee");
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("What company should the committee decide on?");
    expect(container.querySelector(".mode-banner")).toBeNull();
    expect(text()).not.toMatch(/Use demo data|Back to live|New brief|Console · live transcript|Committee · five screens/);
  });

  it("opens Committee demo by URL and keeps Run another idea reachable", async () => {
    window.history.replaceState({}, "", "/?mode=demo");
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("Demo mode — sample committee data");
    await click(button("Convene the committee →"));
    await click(button("Start the debate →"));
    for (const _challenge of toCommitteeView(demoRun).challenges) await click(button("Next challenge"));
    await click(button("Founder pause →"));
    await click(button("Request verdict →"));
    await click(button("Run another idea ↻"));
    expect(text()).toContain("Sample brief");
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).startsWith("/api/debate/"))).toBe(false);
  });

  it("keeps Committee live reset reachable through Run another idea", async () => {
    vi.mocked(fetch).mockImplementation(async (path) => ({ ok: true, status: 200, json: async () => path === "/api/provider-status" ? { configured: true } : { run: { ...demoRun, id: "live-test" } } }) as Response);
    window.history.replaceState({}, "", "/?mode=committee");
    await act(async () => root.render(createElement(RootApp)));
    const inputs = container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".idea form input, .idea form textarea");
    for (const [index, value] of Object.values(demoRun.brief).entries()) await enter(inputs[index], value);
    await act(async () => container.querySelector(".idea form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(button("Run another idea ↻")).toBeDefined();
    await click(button("Run another idea ↻"));
    expect(text()).toContain("Live committee");
    expect(container.querySelector<HTMLTextAreaElement>(".idea textarea")!.value).toBe("");
  });

  it("keeps Committee expired-run recovery reachable through Start again", async () => {
    vi.mocked(fetch).mockImplementation(async (path) => {
      if (path === "/api/provider-status") return { ok: true, json: async () => ({ configured: true }) } as Response;
      if (path === "/api/debate/start") return { status: 200, json: async () => ({ run: runAt("assessments") }) } as Response;
      return { status: 404, json: async () => ({ error: "Run expired" }) } as Response;
    });
    window.history.replaceState({}, "", "/?mode=committee");
    await act(async () => root.render(createElement(RootApp)));
    const inputs = container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".idea form input, .idea form textarea");
    for (const [index, value] of Object.values(demoRun.brief).entries()) await enter(inputs[index], value);
    await act(async () => container.querySelector(".idea form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await click(button("Start again"));
    expect(text()).toContain("Live committee");
    expect(container.querySelector<HTMLTextAreaElement>(".idea textarea")!.value).toBe(demoRun.brief.idea);
  });

  it("opens Console demo with both pages and no API calls, including disabled Chair chat", async () => {
    window.history.replaceState({}, "", "/?mode=console&demo=1");
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("Demo data — sample committee debate");
    expect(container.querySelector<HTMLElement>("#openings-page")!.hidden).toBe(false);
    await click(button("Score changes"));
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show VC score change"]')!);
    expect(container.querySelector<HTMLElement>("#change-vc")!.hidden).toBe(false);
    expect(container.querySelector<HTMLFieldSetElement>(".demo-chair")!.disabled).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
