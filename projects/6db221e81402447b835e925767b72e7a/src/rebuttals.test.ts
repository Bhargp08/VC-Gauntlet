import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SpecialistResponses } from "./App";
import { demoRun, toCommitteeView } from "./committee-view";
import type { RoleEnvelope } from "./contract";

describe("all-specialist response presentation", () => {
  it("renders an unchallenged Engineer's recorded rebuttal alongside the other three", () => {
    const copy = structuredClone(demoRun);
    copy.messages = copy.messages.filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"));
    const review = copy.messages.find((message) => message.speaker === "red_team")!.envelope!;
    review.fields.targetedRoles = ["vc", "customer", "competitor"];
    (review.fields.challengeStatus as string[])[3] = "unavailable";
    (review.fields.challengeUnavailable as string[])[3] = "The Engineer assessment was missing when the Red Team ran.";
    const opening = copy.messages.find((message) => message.speaker === "engineer")!;
    copy.messages.push({ ...opening, id: "engineer-response", stage: "rebuttal",
      envelope: { ...opening.envelope!, stage: "rebuttal", summary: "Normalization needs a production integration test.",
        changed: false, changeReason: "The original feasibility assessment holds." } as RoleEnvelope });
    const view = toCommitteeView(copy);
    const html = renderToStaticMarkup(createElement(SpecialistResponses, { responses: view.rebuttals }));
    expect(html.match(/class="rebuttal-card"/g)).toHaveLength(4);
    expect(html).toContain("Normalization needs a production integration test.");
    expect(html).toContain("No direct challenge");
    expect(html).toContain("The original feasibility assessment holds.");
    expect(html).not.toContain("Rebuttal not recorded yet.");
  });

  it("keeps a missing response pending and an explicit failure visible", () => {
    const copy = structuredClone(demoRun);
    copy.messages = copy.messages.filter((message) => !(message.speaker === "engineer" && message.stage === "rebuttal"));
    copy.failure = { code: "invalid_response", role: "engineer", phase: "rebuttals", message: "Invalid changed flag." };
    const view = toCommitteeView(copy);
    const html = renderToStaticMarkup(createElement(SpecialistResponses, { responses: view.rebuttals }));
    expect(html).toContain("Response failed. Retry the contribution to continue.");
    expect(html).toContain("Revision pending");
    expect(html).not.toContain("Normalization needs a production integration test.");
  });
});
