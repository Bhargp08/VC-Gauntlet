# Console: three pages, forward only

Status: **implemented**. Baseline was `46538ca`; this branch builds on the merged 4-slot Red Team
contract (`9c17640`).

## The Chair has a rubric — verified

`chair.ts` rejects any verdict that is missing these, so every live run has them:

| Field | Shape | Validated |
| --- | --- | --- |
| `demand`, `buildability`, `fundability`, `defensibility` | int 0–10 | each needs a paired `<key>Reason` ≥ 8 chars |
| `confidence` | int 0–100 | separate scale from the four dimensions |
| `killRisks` | exactly 3 distinct strings | yes |
| `brutalSummary` | ≥ 12 chars | yes |
| `strongestArgument` / `outweighedArgument` | ≥ 8 chars, must differ | yes |
| `evidenceWeighting` | ≥ 24 chars, must not say "average" | yes |
| `strongestEvidence`, `weakestAssumption`, `biggestUnresolvedRisk`, `whatChanged`, `finalNote` | ≥ 8–12 chars | yes |
| `debateChanged` + `changeSource` (+ `changeExcerpt` when true) | excerpt must appear in a real message | yes |
| PIVOT: `pivotDimension` ∈ customer/product/wedge/business_model + `pivotDirection` in `finalNote` | yes |
| KILL: `fatalObjection` + `doNotBuild` + "do not build" in `finalNote` | yes |
| GO: `goPain`, `goBuildable`, `goSwitch`, `goRevenue`, `goCompetition` | ≥ 12 chars each | yes |
| `decision.nextSteps` | non-empty array; canonical `[seven-day test, 72-hour MVP]` | yes |

So the "geometry graph with a finite number of values" is honest: four named axes, 0–10, each
carrying a model-written reason. It is **not** an average of specialist scores — the prompt
forbids that and validation rejects the phrase.

`normalizeChairPayload` stores `fields: { ...fields, displayVerdict, confidence, formattedVerdict,
doNotBuild }`, so every narrative field and every `*Reason` reaches the client unchanged. Page 3
needs no server change.

## Navigation

No tabs. The page is derived from run state, so it cannot desync:

- rebuttals not recorded → **page 1**
- any rebuttal recorded, verdict not complete → **page 2**
- `phase === "complete"` with a Chair decision → **page 3**

Forward only. A non-interactive `01 / 03` marker replaces the nav.

Demo mode is `phase: "complete"` at t=0, so it carries its own cursor: a **`Next stage →`** control
at the bottom of pages 1–2 that exists only in demo. Live runs advance as contributions arrive.

## Page 1 — Openings

2×2 first takes. Each quadrant shows the score on the specialist's own scale, the position chip,
the **opening's own** reasoning (`AgentView.openingReason`, from the assessment envelope's
`report`/`rationale`), the biggest risk, and grounding chips for recorded assumptions. `Pending`
and `Score unavailable` stay distinct.

The opening's reasoning is now separate from `AgentView.reason` (the rebuttal's `changeReason`),
which fixes the deferred gap where `whyFrom([opening, rebuttal])` collapsed both stages into one
unlabelled line.

## Page 2 — Score changes

- One generated attribution sentence above the graph, built only from recorded facts.
- Bars keep their own scale; the Red Team's `revisionPosition` is ticked on the named
  specialist's bars, with a note that no replacement score was assigned.
- A cause chip per row: `Challenged · revised ↓13`, `Challenged · held firm`,
  `Challenged · moved without citing it`, `No challenge filed`, `Not reviewed`,
  `Challenged · rebuttal pending`.
- Dossiers read in causal order: challenge claim + why + **what must be true** → the
  specialist's answer and stated reason → the resulting score.
- Declined slots render with the Red Team's `challengeUnavailable` reason instead of vanishing.

No cause is inferred. When a score moves and the rebuttal does not attribute it, the chip says so.

## Page 3 — Committee Chair

1. **Verdict lockup** — `GO` / `PIVOT` / `KILL` at display size, `brutalSummary`, `ConfidenceGauge`.
2. **Decision geometry** — the 4-axis radar plus a legend giving each axis's `n/10` and its
   recorded reason. A profile, not a grade.
3. **Why the Chair decided this** — strongest argument vs what it outweighed +
   `evidenceWeighting`, strongest evidence, weakest assumption, biggest unresolved risk,
   what changed and its recorded source.
4. **What the committee recommends** — `nextSteps` in order, the pivot card, `finalNote`.
5. **Kill risks** — exactly three.
6. **Chat drawer** — right edge, see below.

## Chat drawer

`ChairConversation` is unchanged. The drawer keeps it mounted and slides it off-canvas, so drafts
and transcript survive open/close. A vertical bookmark juts from the right edge (at the viewport
edge when closed, attached to the panel's left edge when open), with `aria-expanded` /
`aria-controls`; Escape closes. Width `min(440px, 94vw)`. Demo mode opens it but shows the
existing disabled fieldset, since chat needs a live run.

## View-layer work (additive)

`committee-view.ts`:

- `AgentView.openingReason` and `AgentView.changed`.
- `ChallengeSlotView[]` on `view.challengeSlots` — **every** slot including declined ones, with
  `status`, `must` and the Red Team's `reason`. `view.challenges` keeps only substantive slots so
  the network diagram, `rebuttals.targeted` and `App.tsx` are unaffected.
- `RevisionView` on `view.revision` — `warranted`, `target`, `position`, `positionScore`, `reason`.
- `VerdictDetail` on `view.verdictDetail` — typed Chair block; `verdict: string | null` stays for
  `App.tsx`.
- `radar` entries gain `reason` from the matching `<dimension>Reason` field.

`chairChrome.tsx` now owns `Why`, `Radar`, `RadarShape` and `ConfidenceGauge`; `App.tsx` imports
them instead of defining them, so both shells share one implementation.

Untouched: `redTeam.ts`, contract validation, `SPECIALIST_SCORE_SPECS` as the only score source,
`server.ts`, prompts, and `?demo=1`.

## Demo fixture

`demoRun` now matches the merged contract: four Red Team slots (`engineer` declined with a stated
reason, so the "no challenge — here's why" state is visible), `challengeMust`, a warranted
revision naming the customer's 80, and the Chair narrative fields plus four `*Reason`s. Without
that, page 2 could never show a declined slot and page 3 would render three empty sections.
