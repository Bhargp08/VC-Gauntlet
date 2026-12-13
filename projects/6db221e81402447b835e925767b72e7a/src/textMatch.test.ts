import { describe, expect, it } from "vitest";
import { hasAnchor } from "./textMatch";

describe("hasAnchor", () => {
  const source = "Clinic managers said they would pay for this every month, but none has signed.";

  it("accepts an exact quote and a close paraphrase of 8+ characters", () => {
    expect(hasAnchor(source, "said they would pay for this every month")).toBe(true);
    expect(hasAnchor(source, "Clinic managers say they would pay for this each month")).toBe(true);
  });

  it("rejects quotes shorter than 8 characters and text the source never said", () => {
    expect(hasAnchor(source, "pay")).toBe(false);
    expect(hasAnchor(source, "Clinic owners have already signed annual contracts")).toBe(false);
  });
});
