import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { toCommitteeView, type AgentView, type ChallengeSlotView, type CommitteeView } from "./committee-view";
import type { DebateRun } from "./debate";
import { ChairConversation } from "./ChairConversation";
import { ScoreBars } from "./ScoreChanges";
import { ConfidenceGauge, RadarShape } from "./chairChrome";

type Page = 1 | 2 | 3;

const pageNames: Record<Page, string> = { 1: "Openings", 2: "After the challenge", 3: "Committee Chair" };

/** The page is a property of the run, so it cannot be navigated out of step with the data. */
function pageFor(run: DebateRun): Page {
  const decided = run.messages.some((message) => message.speaker === "chair" && message.stage === "verdict" && message.envelope?.decision);
  if (run.phase === "complete" && decided) return 3;
  // The challenge is page two's opening event: the reader moves on as soon as it is recorded.
  if (run.messages.some((message) => message.stage === "challenge" || message.stage === "rebuttal")) return 2;
  return 1;
}

type CauseKind = "revised" | "held" | "unaccounted" | "declined" | "awaiting" | "unreviewed" | "unstated";
type Cause = { kind: CauseKind; text: string; detail: string | null };

function moveText(agent: AgentView): string {
  if (agent.delta == null || agent.delta === 0) return "";
  return `${agent.delta > 0 ? "↑" : "↓"}${Math.abs(agent.delta)}`;
}

function causeFor(agent: AgentView, slot: ChallengeSlotView | undefined): Cause {
  const move = moveText(agent);
  if (!slot) return { kind: "unreviewed", text: "Not reviewed", detail: "The Red Team recorded no slot for this specialist." };
  if (slot.status === "unavailable") return { kind: "declined", text: "No challenge filed", detail: slot.reason };
  if (agent.movement === "pending") return { kind: "awaiting", text: "Challenged · rebuttal pending", detail: null };
  if (agent.changed === true) return { kind: "revised", text: `Challenged · revised${move ? ` ${move}` : ""}`, detail: null };
  if (agent.changed === false && (agent.delta ?? 0) === 0) return { kind: "held", text: "Challenged · held firm", detail: null };
  if (agent.changed === false) return { kind: "unaccounted", text: `Challenged · moved without citing it${move ? ` ${move}` : ""}`, detail: "The score moved, but the rebuttal did not attribute it to the challenge." };
  return { kind: "unstated", text: `Challenged${move ? ` ${move}` : ""}`, detail: "The rebuttal did not state whether the challenge changed the score." };
}

function listOf(values: string[]): string {
  if (values.length <= 1) return values[0] ?? "";
  return `${values.slice(0, -1).join(", ")} and ${values[values.length - 1]}`;
}

/** One sentence built only from recorded facts, so the graph can be read before any dossier is opened. */
function attributionSentence(view: CommitteeView): string {
  const total = view.challengeSlots.length;
  if (total === 0) return "No Red Team review is recorded for this run, so no score change is attributed to a challenge.";
  const causeOf = (agent: AgentView) => causeFor(agent, view.challengeSlots.find((slot) => slot.target?.id === agent.id));
  const named = (kind: CauseKind) => view.specialists.filter((agent) => causeOf(agent).kind === kind).map((agent) => agent.label);
  const terms = (kind: CauseKind) => view.specialists.filter((agent) => causeOf(agent).kind === kind).map((agent) => `${agent.label}${moveText(agent) ? ` ${moveText(agent)}` : ""}`);
  const substantive = view.challengeSlots.filter((slot) => slot.status === "substantive").length;
  const declined = view.challengeSlots.filter((slot) => slot.status === "unavailable").map((slot) => slot.target?.label ?? `slot ${slot.slot + 1}`);
  const sentences = [`The Red Team filed ${substantive} of ${total} challenge${total === 1 ? "" : "s"}.`];
  if (named("revised").length) sentences.push(`${listOf(terms("revised"))} revised after being challenged.`);
  if (named("held").length) sentences.push(`${listOf(named("held"))} held firm under challenge.`);
  if (named("unaccounted").length) sentences.push(`${listOf(terms("unaccounted"))} moved without citing the challenge.`);
  if (declined.length) sentences.push(`${listOf(declined)} ${declined.length === 1 ? "was" : "were"} not challenged, with a stated reason.`);
  if (named("unreviewed").length) sentences.push(`${listOf(named("unreviewed"))} ${named("unreviewed").length === 1 ? "was" : "were"} not reviewed.`);
  return sentences.join(" ");
}

function GroundingList({ agent }: { agent: AgentView }) {
  const assumptions = agent.why?.assumptions ?? [];
  if (!assumptions.length) return null;
  return <ul className="grounding-chips">{assumptions.map((claim) => <li key={`${claim.grounding}-${claim.statement}`}><span>{claim.grounding.replaceAll("_", " ")}</span>{claim.statement}</li>)}</ul>;
}

function PageHead({ page }: { page: Page }) {
  return <header className="console-page-head">
    <p className="console-step">0{page}<span> / 03</span></p>
    <p className="console-page-name">{pageNames[page]}</p>
  </header>;
}

function Openings({ view }: { view: CommitteeView }) {
  return <section id="openings-page" aria-labelledby="openings-heading">
    <div className="page-intro"><p className="eyebrow">Independent first takes</p><h2 id="openings-heading">Four opening positions.</h2><p>Each specialist scores the idea alone, before the Red Team sees it. Open a take to read the reasoning behind it.</p></div>
    <div className="opening-grid">{view.specialists.map((agent) => {
      const risk = agent.why?.risk;
      const phrase = agent.positionSentence ?? agent.initialPosition ?? "Opening not recorded yet";
      // Enough of the scorecard to follow the reasoning, without turning the card into a dossier.
      const points = agent.openingPoints.slice(0, 3);
      const detail = Boolean(agent.openingReason || points.length || risk || (agent.why?.assumptions ?? []).length);
      return <article className="opening-quadrant" key={agent.id} aria-label={`${agent.label} opening`} style={{ "--agent": agent.color } as CSSProperties}>
        <header><h3><span aria-hidden="true">{agent.icon}</span> {agent.label}</h3><p className="opening-mandate">{agent.mandate}</p></header>
        <p className="opening-score">{agent.initialScore == null ? <span className="score-fallback">{agent.initialPosition == null ? "Pending" : "Score unavailable"}</span> : <>{agent.initialScore}<small>/{agent.scale}</small></>}</p>
        {detail ? <details className="opening-detail">
          <summary className="opening-phrase">{phrase}</summary>
          {agent.openingReason ? <p className="opening-reason">{agent.openingReason}</p> : null}
          {points.length ? <ul className="opening-points">{points.map((point) => <li key={point}>{point}</li>)}</ul> : null}
          {risk ? <p className="opening-risk"><b>Biggest risk</b>{risk}</p> : null}
          <GroundingList agent={agent} />
        </details> : <p className="opening-position">{phrase}</p>}
      </article>;
    })}</div>
  </section>;
}

function ScoreChanges({ view, open, setOpen }: { view: CommitteeView; open: string | null; setOpen: (id: string | null) => void }) {
  const biggestRisk = view.biggestRisk;
  return <section id="changes-page" aria-labelledby="changes-heading">
    <div className="page-intro"><p className="eyebrow">What moved, and who moved it</p><h2 id="changes-heading">Where the scores moved.</h2><p>Each change is attributed to the recorded challenge. Nothing here infers a cause the debate did not state.</p></div>
    <p className="attribution" aria-label="Attribution summary">{attributionSentence(view)}</p>
    <section className="console-score-graph" aria-label="Specialist score changes graph">
      {view.specialists.map((agent) => {
        const slot = view.challengeSlots.find((item) => item.target?.id === agent.id);
        const cause = causeFor(agent, slot);
        const flagged = biggestRisk?.target?.id === agent.id;
        return <div className="graph-row" key={agent.id} style={{ "--agent": agent.color } as CSSProperties}>
          <button className="specialist-node" aria-label={`Show ${agent.label} score change`} aria-controls={`change-${agent.id}`} aria-expanded={open === agent.id} onClick={() => setOpen(open === agent.id ? null : agent.id)}><span className="node-circle" aria-hidden="true">{agent.short}</span><span>{agent.label}</span></button>
          <div className="graph-body">
            <ScoreBars agent={agent} />
            <p className={`cause cause-${cause.kind}`}>{cause.text}{cause.detail ? <small>{cause.detail}</small> : null}</p>
            {flagged ? <p className="biggest-risk-note"><b>Red Team’s biggest risk</b>{biggestRisk.decision ? `“${biggestRisk.decision}”` : null}{biggestRisk.why ? ` — ${biggestRisk.why}` : null} It did not assign a replacement score.</p> : null}
          </div>
        </div>;
      })}
      <p className="graph-note">Each bar uses the specialist’s own scale. Only the specialist can rescore itself; the Red Team never proposes a score.</p>
    </section>
    <div className="specialist-sections">{view.specialists.map((agent) => {
      const slot = view.challengeSlots.find((item) => item.target?.id === agent.id);
      const cause = causeFor(agent, slot);
      return <section className="specialist-change" key={agent.id} style={{ "--agent": agent.color } as CSSProperties}>
        <h3><button aria-expanded={open === agent.id} aria-controls={`change-${agent.id}`} onClick={() => setOpen(open === agent.id ? null : agent.id)}><span>{agent.label}</span><span className={`cause-tag cause-${cause.kind}`}>{cause.text}</span><span aria-hidden="true">{open === agent.id ? "−" : "+"}</span></button></h3>
        <div id={`change-${agent.id}`} hidden={open !== agent.id}>
          <p className="eyebrow">Challenge → answer → score</p>
          {slot?.status === "substantive" ? <>
            <h4>Challenged decision</h4>
            <blockquote>{slot.decision ?? "Challenged decision unavailable."}{slot.scoreLabel ? <cite>{slot.scoreLabel}</cite> : null}</blockquote>
            <h4>Red Team counter-case</h4>
            {slot.counterCase ? <p>{slot.counterCase}</p> : null}
            {slot.evidence ? <p className="evidence-label"><b>Evidence</b>{slot.evidence}</p> : null}
            {slot.question ? <p className="must"><b>Question to answer</b>{slot.question}</p> : null}
          </> : slot?.status === "unavailable" ? <>
            <h4>No challenge filed</h4>
            <p className="declined-note">{slot.reason ?? "The Red Team recorded a declined slot without a reason."}</p>
          </> : slot ? <>
            <h4>Challenge recorded without a slot</h4>
            <p>This run predates the fixed Red Team slots, so the claim is not attributed to this specialist.</p>
          </> : <>
            <h4>Not reviewed</h4>
            <p>No Red Team slot was recorded for this specialist.</p>
          </>}
          <h4>{agent.label}’s answer</h4>
          {slot?.responsePending ? <p>Rebuttal not recorded yet.</p> : <>
            <p className="challenge-answer">{slot?.answer ?? "No direct answer to the question was recorded."}</p>
            {slot?.response ? <p>{slot.response}</p> : null}
          </>}
          {agent.reason ? <p className="specialist-reason"><b>Reason given</b>{agent.reason}</p> : null}
          <h4>Resulting score</h4>
          <ScoreBars agent={agent} />
          <p className={`cause cause-${cause.kind}`}>{cause.text}</p>
        </div>
      </section>;
    })}</div>
  </section>;
}

function ChairDrawer({ demo, children }: { demo: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  return <div className="chair-drawer" data-open={open}>
    <button type="button" className="chair-bookmark" aria-expanded={open} aria-controls="chair-chat-panel" onClick={() => setOpen(!open)}><span aria-hidden="true">{open ? "›" : "‹"}</span>Ask the Chair</button>
    <aside id="chair-chat-panel" className="chair-drawer-panel" aria-label="Chair conversation" aria-hidden={!open}>
      {demo ? <fieldset className="demo-chair" disabled><legend>Chair conversation is available in live debates.</legend>{children}</fieldset> : children}
    </aside>
  </div>;
}

function Chair({ view, run, demo }: { view: CommitteeView; run: DebateRun; demo: boolean }) {
  const detail = view.verdictDetail;
  if (!detail) return <section id="chair-page" aria-labelledby="chair-heading"><div className="page-intro"><p className="eyebrow">The decision</p><h2 id="chair-heading">The Committee Chair.</h2></div><p>The Chair has not recorded a verdict for this run yet.</p></section>;
  const change = detail.whatChanged ?? null;
  return <section id="chair-page" aria-labelledby="chair-heading">
    <div className="chair-lockup">
      <p className={`verdict-mark verdict-${detail.verdict ?? "unknown"}`}>{detail.display}</p>
      <div className="lockup-copy">
        <p className="eyebrow">The committee’s decision</p>
        <p className="brutal-summary">{detail.brutalSummary ?? view.summary ?? "The Chair did not record a summary."}</p>
        {detail.confidence == null ? <p className="muted">Confidence unavailable.</p> : <ConfidenceGauge value={detail.confidence} />}
      </div>
    </div>
    {detail.doNotBuild ? <p className="do-not-build" role="note"><b>Do not build.</b> {detail.finalNote ?? "The Chair recorded a stop decision."}</p> : null}

    <section className="chair-block geometry" aria-labelledby="geometry-heading">
      <h3 id="geometry-heading">Decision geometry</h3>
      <p className="geometry-note">Four dimensions the Chair graded on a 0–10 scale, each with the reason it recorded. This is a profile, not an average of the specialist scores.</p>
      <div className="geometry-body">
        {view.radar ? <div className="geometry-chart"><RadarShape values={view.radar} labels={false} /><p className="geometry-caption">Clockwise from the top: {view.radar.map((axis) => axis.label).join(" · ")}</p></div> : null}
        {view.radar ? <dl className="geometry-legend">{view.radar.map((axis) => <div key={axis.label} className="geometry-axis"><dt>{axis.label} <b>{axis.value}<small>/{axis.max}</small></b></dt><span className="axis-bar"><i style={{ width: `${(axis.value / axis.max) * 100}%` }} /></span><dd>{axis.reason ?? "No reason recorded for this axis."}</dd></div>)}</dl> : <p className="muted">Dimension scores are unavailable in this run.</p>}
      </div>
    </section>

    <section className="chair-block" aria-labelledby="reasoning-heading">
      <h3 id="reasoning-heading">Why the Chair decided this</h3>
      {detail.strongestArgument ? <article className="reason-row"><h4>Strongest argument</h4><p>{detail.strongestArgument}</p>{detail.outweighedArgument ? <><h4>What it outweighed</h4><p>{detail.outweighedArgument}</p></> : null}{detail.evidenceWeighting ? <p className="muted">{detail.evidenceWeighting}</p> : null}</article> : null}
      {detail.strongestEvidence ? <article className="reason-row"><h4>Strongest evidence</h4><p>{detail.strongestEvidence}</p></article> : null}
      {detail.weakestAssumption ? <article className="reason-row"><h4>Weakest assumption</h4><p>{detail.weakestAssumption}</p></article> : null}
      {detail.biggestUnresolvedRisk ? <article className="reason-row"><h4>Biggest unresolved risk</h4><p>{detail.biggestUnresolvedRisk}</p></article> : null}
      {change ? <article className="reason-row"><h4>What changed</h4><p>{change}</p>{detail.changeSource ? <p className="muted">Recorded source: {detail.changeSource.replaceAll("_", " ")}</p> : null}</article> : null}
      {detail.debateChanged === false ? <p className="muted">The debate changed the reasoning but not the conclusion.</p> : null}
    </section>

    <section className="chair-block" aria-labelledby="recommends-heading">
      <h3 id="recommends-heading">What the committee recommends</h3>
      {detail.nextSteps.length ? <ol className="next-steps">{detail.nextSteps.map((step, index) => <li key={step}><span aria-hidden="true">{String(index + 1).padStart(2, "0")}</span><p>{step}</p></li>)}</ol> : <p className="muted">No next steps were recorded.</p>}
      {detail.pivotDirection ? <article className="pivot-card"><h4>{detail.pivotDimension ? `Pivot the ${detail.pivotDimension.replaceAll("_", " ")}` : "Recommended pivot"}</h4><p>{detail.pivotDirection}</p></article> : null}
      {detail.finalNote && !detail.doNotBuild ? <p className="final-note">{detail.finalNote}</p> : null}
    </section>

    {detail.killRisks.length ? <section className="chair-block kills" aria-labelledby="kills-heading"><h3 id="kills-heading">Kill risks to solve</h3><ul>{detail.killRisks.map((risk) => <li key={risk}>{risk}</li>)}</ul></section> : null}

    <ChairDrawer demo={demo}><ChairConversation key={run.id} runId={run.id} /></ChairDrawer>
  </section>;
}

export function ConsolePages({ run, demo = false }: { run: DebateRun; demo?: boolean }) {
  const view = toCommitteeView(run);
  const [open, setOpen] = useState<string | null>(null);
  const [demoStep, setDemoStep] = useState<Page>(1);
  const page: Page = demo ? demoStep : pageFor(run);
  return <div className="console-pages">
    <PageHead page={page} />
    {demo && <p className="page-hint">Sample walkthrough for layout review. A live run advances these pages on its own.</p>}
    {page === 1 ? <Openings view={view} /> : null}
    {page === 2 ? <ScoreChanges view={view} open={open} setOpen={setOpen} /> : null}
    {page === 3 ? <Chair view={view} run={run} demo={demo} /> : null}
    {demo && page < 3 ? <div className="console-step-footer"><p>Sample page {page} of 3.</p><button className="console-next" onClick={() => setDemoStep((step) => (step + 1) as Page)}>Next stage →</button></div> : null}
  </div>;
}
