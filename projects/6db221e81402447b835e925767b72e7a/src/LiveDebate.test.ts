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
async function flush(times = 8) { for (let index = 0; index < times; index += 1) await act(async () => { await Promise.resolve(); }); }
async function renderPages(run: DebateRun, demo = false) { await act(async () => root.render(createElement(ConsolePages, { run, demo }))); }
const challengeMessage = demoRun.messages.find((message) => message.stage === "challenge")!;
const chairMessage = demoRun.messages.find((message) => message.stage === "verdict")!;
async function advance(stages: number) { for (let index = 0; index < stages; index += 1) await click(button("Next stage →")); }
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

const ENGINEER_MISSING = "The Engineer assessment was missing when the Red Team ran.";

function declineEngineer(run: DebateRun) {
  run.messages = run.messages.map((message) => {
    if (message.speaker !== "red_team") return message;
    const copy = structuredClone(message);
    (copy.envelope!.fields.challengeStatus as string[])[3] = "unavailable";
    (copy.envelope!.fields.challengeUnavailable as string[])[3] = ENGINEER_MISSING;
    return copy;
  });
}

describe("Console pages", () => {
  it("opens on the openings page with each specialist's own opening reasoning", async () => {
    await renderPages(runAt("assessments"));
    const page = container.querySelector<HTMLElement>("#openings-page")!;
    expect(page).not.toBeNull();
    expect(container.querySelector("#changes-page")).toBeNull();
    expect(container.querySelector(".console-step")!.textContent).toContain("01");
    const quadrants = page.querySelectorAll(".opening-quadrant");
    expect(quadrants).toHaveLength(4);
    for (const [index, agent] of toCommitteeView(demoRun).specialists.entries()) {
      expect(quadrants[index].textContent).toContain(`${agent.initialScore}/${SPECIALIST_SCORE_SPECS[agent.id as SpecialistRole].max}`);
      expect(quadrants[index].textContent).toContain(agent.positionSentence ?? agent.initialPosition);
      expect(quadrants[index].textContent).toContain(agent.openingReason);
    }
    // The opening's own report is page one's content; the rebuttal's reason is not.
    expect(page.textContent).toContain("The pain is real, but the buyer and the wedge are still too broad");
    expect(page.textContent).not.toContain("The initial wedge is smaller than the headline market.");
  });

  it("shows one short sentence per specialist and expands the reasoning on click", async () => {
    await renderPages(runAt("assessments"));
    const view = toCommitteeView(demoRun);
    for (const agent of view.specialists) {
      const card = container.querySelector(`[aria-label="${agent.label} opening"]`)!;
      const summary = card.querySelector("summary");
      expect(summary?.textContent).toBe(agent.positionSentence);
      expect(summary?.textContent).not.toBe("MAYBE");
      expect(summary?.textContent).not.toBe("WATCH");
    }
    // No enum label survives as a chip: every specialist reads as a sentence.
    expect(container.querySelector("#openings-page")!.textContent).not.toContain("COPYABLE_FEATURE");
    const vc = container.querySelector('[aria-label="VC opening"]')!;
    expect(vc.querySelector<HTMLDetailsElement>("details")!.open).toBe(false);
    await click(vc.querySelector("summary") as HTMLElement);
    expect(vc.querySelector<HTMLDetailsElement>("details")!.open).toBe(true);
    expect(vc.textContent).toContain("The pain is real, but the buyer and the wedge are still too broad");
  });

  it("adds a few of the opening's own scorecard points as plain sentences, and no rebuttal text", async () => {
    await renderPages(runAt("assessments"));
    const vc = toCommitteeView(demoRun).specialists.find((agent) => agent.id === "vc")!;
    expect(vc.openingPoints.length).toBeGreaterThanOrEqual(2);
    const card = container.querySelector('[aria-label="VC opening"]')!;
    await click(card.querySelector("summary") as HTMLElement);
    const points = [...card.querySelectorAll(".opening-points li")].map((item) => item.textContent);
    // Capped at three so the card stays readable, and taken from the opening only.
    expect(points).toEqual(vc.openingPoints.slice(0, 3));
    expect(points.length).toBeLessThanOrEqual(3);
    expect(points[0]).toBe("Audit prep is budgeted and recurring.");
    // The read-out carries the substance, not the scorecard slot names.
    expect(points.join(" ")).not.toMatch(/strongest investment case|kill shot question|one line verdict/i);
    // And it never repeats the sentence the chip already shows.
    expect(points).not.toContain(vc.positionSentence);
    expect(card.textContent).not.toContain("The initial wedge is smaller than the headline market.");
  });

  it("advances the whole debate itself: four openings in seat order, the Red Team, then the four rebuttals", async () => {
    const fetchMock = vi.mocked(fetch);
    let advances = 0;
    const rebuttals = demoRun.messages.filter((message) => message.stage === "rebuttal");
    fetchMock.mockImplementation(async (path) => {
      if (path === "/api/provider-status") return { ok: true, json: async () => ({ configured: true }) } as Response;
      if (path === "/api/debate/start") return { ok: true, status: 200, json: async () => ({ run: runAt("assessments", []) }) } as Response;
      advances += 1;
      // Mirror the server: VC, Customer, Competitor, Engineer, Red Team, four rebuttals.
      if (advances < 4) return { ok: true, status: 200, json: async () => ({ run: runAt("assessments", openingMessages.slice(0, advances)) }) } as Response;
      if (advances === 4) return { ok: true, status: 200, json: async () => ({ run: runAt("challenge", openingMessages) }) } as Response;
      if (advances === 5) return { ok: true, status: 200, json: async () => ({ run: runAt("rebuttals", [...openingMessages, challengeMessage]) }) } as Response;
      const soFar = rebuttals.slice(0, advances - 5);
      return { ok: true, status: 200, json: async () => ({ run: runAt(advances < 9 ? "rebuttals" : "founder", [...openingMessages, challengeMessage, ...soFar]) }) } as Response;
    });
    await act(async () => root.render(createElement(LiveDebate)));
    await start();
    await flush(80);
    expect(advances).toBe(9);
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/debate/advance")).toHaveLength(9);
    expect(container.querySelector(".debate-head h2")!.textContent).toBe("Founder discussion");
    // The reader is moved along with the run, and no per-contribution button is offered.
    expect(container.querySelector("#changes-page")).not.toBeNull();
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).not.toContain("Generate next contribution");
  });

  it("distinguishes pending openings from missing scores", async () => {
    const noScore = structuredClone(openingMessages[1]);
    delete noScore.envelope!.fields.adoptionScore;
    await renderPages(runAt("assessments", [noScore]));
    const quadrants = container.querySelectorAll(".opening-quadrant");
    expect(quadrants[0].textContent).toContain("Pending");
    expect(quadrants[1].textContent).toContain("Score unavailable");
    expect(quadrants[1].textContent).toContain("Operators would trial this beside a scheduled audit.");
  });

  it("derives the page from the run and never offers a way back", async () => {
    const messages = [...openingMessages, challengeMessage, demoRun.messages.find((message) => message.id === "b1")!];
    await renderPages(runAt("challenge"));
    expect(container.querySelector("#openings-page")).not.toBeNull();
    await renderPages(runAt("rebuttals", messages));
    expect(container.querySelector("#changes-page")).not.toBeNull();
    expect(container.querySelector("#openings-page")).toBeNull();
    await renderPages(runAt("founder", messages));
    expect(container.querySelector("#changes-page")).not.toBeNull();
    await renderPages(runAt("verdict", messages));
    expect(container.querySelector("#changes-page")).not.toBeNull();
    await renderPages(runAt("complete", [...messages, chairMessage]));
    expect(container.querySelector("#chair-page")).not.toBeNull();
    expect(container.querySelector("#changes-page")).toBeNull();
    expect(container.querySelector(".console-step")!.textContent).toContain("03");
    expect(container.querySelectorAll("nav button")).toHaveLength(0);
  });

  it("reads the dossier in causal order: challenge, then the answer, then the score", async () => {
    await renderPages(demoRun, true);
    await advance(1);
    expect(container.querySelectorAll(".specialist-node")).toHaveLength(4);
    expect(container.querySelectorAll(".specialist-change")).toHaveLength(4);
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show Customer score change"]')!);
    const section = container.querySelector<HTMLElement>("#change-customer")!;
    expect(section.hidden).toBe(false);
    expect(section.querySelector(".score-move")?.textContent).toContain("80 → 60");
    expect(section.textContent).toContain("Operators would pay if this removes the audit scramble.");
    expect(section.textContent).toContain("adoptionScore 80/100");
    expect(section.textContent).toContain("subscription competes with a sunk cost");
    expect(section.textContent).toContain("Which clinic has paid, or committed budget, before an audit date was set?");
    expect(section.textContent).toContain("No clinic has paid yet; payment is plausible only when an audit date is already booked.");
    expect(section.textContent).toContain("The proof is strongest when tied to a scheduled compliance event.");
    const order = ["Challenged decision", "Red Team counter-case", "Question to answer", "Customer’s answer", "Resulting score"].map((label) => section.textContent!.indexOf(label));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(container.querySelector<HTMLElement>("#change-vc")!.hidden).toBe(true);
  });

  it("labels every move with its recorded cause instead of a bare delta", async () => {
    const copy = structuredClone(demoRun);
    const customer = copy.messages.find((message) => message.id === "b2")!;
    customer.envelope!.changed = false;
    customer.envelope!.fields.adoptionScore = 80;
    declineEngineer(copy);
    await renderPages(copy, true);
    await advance(1);
    const rows = [...container.querySelectorAll<HTMLElement>(".graph-row")];
    expect(rows[0].querySelector(".cause")!.textContent).toContain("Challenged · revised ↓13");
    expect(rows[1].querySelector(".cause")!.textContent).toContain("Challenged · held firm");
    expect(rows[2].querySelector(".cause")!.textContent).toContain("Challenged · revised ↑10");
    expect(rows[3].querySelector(".cause")!.textContent).toContain("No challenge filed");
    expect(rows[3].querySelector(".cause")!.textContent).toContain(ENGINEER_MISSING);
    expect(container.querySelector(".bar-tick")).toBeNull();
    const attribution = container.querySelector(".attribution")!.textContent;
    expect(attribution).toContain("The Red Team filed 3 of 4 challenges.");
    expect(attribution).toContain("Customer held firm under challenge.");
    expect(attribution).toContain("Engineer was not challenged, with a stated reason.");
  });

  it("shows a declined challenge with its recorded reason instead of a silent gap", async () => {
    const engineer = structuredClone(demoRun.messages.find((message) => message.speaker === "engineer")!);
    engineer.id = "engineer-rebuttal"; engineer.stage = "rebuttal";
    engineer.envelope!.stage = "rebuttal"; engineer.envelope!.changeReason = null;
    engineer.envelope!.rationale = "Connector scope keeps delivery feasible.";
    engineer.envelope!.summary = "An unchallenged Engineer still answers.";
    const withoutExistingRebuttal = demoRun.messages.filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"));
    const run = runAt("founder", [...withoutExistingRebuttal, engineer]);
    declineEngineer(run);
    await renderPages(run, true); await advance(1);
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show Engineer score change"]')!);
    const section = container.querySelector<HTMLElement>("#change-engineer")!;
    expect(section.textContent).toContain("No challenge filed");
    expect(section.textContent).toContain(ENGINEER_MISSING);
    expect(section.textContent).toContain("An unchallenged Engineer still answers.");
    expect(section.textContent).toContain("Connector scope keeps delivery feasible.");
    expect(section.textContent).not.toContain("No targeted Red Team challenge recorded.");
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
      await renderPages(run, true);
      expect(container.querySelector('[aria-label="Customer opening"]')!.textContent).toContain("80/100");
      expect(toCommitteeView(run).specialists.find((agent) => agent.id === "customer")!.scale).toBe(100);
      await advance(1);
      const bars = container.querySelectorAll<HTMLElement>(".graph-row")[1].querySelectorAll<HTMLElement>("i b");
      expect(bars[0].style.width).toBe("80%");
      expect(bars[1].style.width).toBe("60%");
    } finally { specs.customer.max = oldMax; }
  });

  it("gives the Chair a page of its own: verdict, rubric geometry, reasoning and recommendations", async () => {
    await renderPages(demoRun, true);
    await advance(2);
    const page = container.querySelector<HTMLElement>("#chair-page")!;
    expect(container.querySelector("#changes-page")).toBeNull();
    expect(page.querySelector(".verdict-mark")!.textContent).toBe("PIVOT");
    expect(page.textContent).toContain("A real compliance obligation with an unproven buyer");
    expect(page.querySelector(".gauge")!.textContent).toContain("76%");
    const axes = page.querySelectorAll(".geometry-axis");
    expect(axes).toHaveLength(4);
    expect(axes[0].textContent).toContain("Demand");
    expect(axes[0].textContent).toContain("7/10");
    expect(axes[0].textContent).toContain("Audit preparation is a recurring");
    expect(axes[3].textContent).toContain("Defensibility");
    expect(axes[3].textContent).toContain("an EHR suite can bundle a shallow checklist");
    expect(page.textContent).toContain("Compliance deadlines are dated and unavoidable");
    expect(page.textContent).toContain("That clinics will pay per project");
    expect(page.textContent).toContain("Prove renewal after the first compliance cycle");
    expect(page.querySelectorAll(".next-steps li")).toHaveLength(2);
    expect(page.querySelector(".pivot-card")!.textContent).toContain("Start with clinic compliance teams");
    expect(page.querySelectorAll(".kills li")).toHaveLength(3);
    expect(page.textContent).toContain("The audit trigger may not create recurring urgency.");
  });

  it("keeps the Chair chat mounted in a drawer and preserves the draft when it closes", async () => {
    await renderPages(demoRun, true);
    await advance(2);
    const drawer = container.querySelector<HTMLElement>(".chair-drawer")!;
    const bookmark = container.querySelector<HTMLButtonElement>(".chair-bookmark")!;
    expect(drawer.dataset.open).toBe("false");
    expect(bookmark.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("#chair-chat-panel")!.getAttribute("aria-hidden")).toBe("true");
    await click(bookmark);
    expect(drawer.dataset.open).toBe("true");
    expect(bookmark.getAttribute("aria-expanded")).toBe("true");
    await enter(container.querySelector<HTMLTextAreaElement>("#chair-question")!, "What evidence would change this verdict?");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(drawer.dataset.open).toBe("false");
    expect(container.querySelector<HTMLTextAreaElement>("#chair-question")!.value).toBe("What evidence would change this verdict?");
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
    await flush(12);
    expect(container.querySelector("#changes-page")).not.toBeNull();
    await enter(container.querySelector<HTMLTextAreaElement>("#founder-question")!, "We have signed pilots.");
    await click(button("Add to discussion"));
    expect(container.querySelector<HTMLTextAreaElement>("#founder-question")).toBeNull();
    await click(button("Retry Customer contribution"));
    expect(container.querySelector<HTMLTextAreaElement>("#founder-question")!.value).toBe("");
    await click(button("Request verdict"));
    expect(container.querySelector("#chair-page .verdict-chat")).not.toBeNull();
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

  it("opens Console demo on page one and walks to the Chair with no API calls", async () => {
    window.history.replaceState({}, "", "/?mode=console&demo=1");
    await act(async () => root.render(createElement(RootApp)));
    expect(text()).toContain("Demo data — sample committee debate");
    expect(container.querySelector("#openings-page")).not.toBeNull();
    await click(button("Next stage →"));
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Show VC score change"]')!);
    expect(container.querySelector<HTMLElement>("#change-vc")!.hidden).toBe(false);
    await click(button("Next stage →"));
    expect(container.querySelector("#chair-page")).not.toBeNull();
    expect(container.querySelector<HTMLFieldSetElement>(".demo-chair")!.disabled).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
