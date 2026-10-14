import { useEffect, useRef, useState, type CSSProperties } from "react";
import { toCommitteeView } from "./committee-view";
import type { DebateRun } from "./debate";
import { ChairConversation } from "./ChairConversation";
import { ScoreBars, ScoreMove } from "./ScoreChanges";

const rebuttalsFinished = (phase: DebateRun["phase"]) => ["founder", "verdict", "complete"].includes(phase);

export function ConsolePages({ run, demo = false }: { run: DebateRun; demo?: boolean }) {
  const view = toCommitteeView(run);
  const [page, setPage] = useState<"openings" | "changes">("openings");
  const [selected, setSelected] = useState<string | null>(null);
  const previousPhase = useRef(run.phase);
  const unlocked = run.messages.some((message) => message.stage === "rebuttal");

  useEffect(() => {
    if (unlocked && !rebuttalsFinished(previousPhase.current) && rebuttalsFinished(run.phase)) setPage("changes");
    previousPhase.current = run.phase;
  }, [run.phase, unlocked]);

  return <div className="console-pages">
    <nav className="console-toggle" aria-label="Console pages">
      <button id="openings-tab" aria-controls="openings-page" aria-pressed={page === "openings"} onClick={() => setPage("openings")}>Openings</button>
      <button id="changes-tab" aria-controls="changes-page" aria-pressed={page === "changes"} disabled={!unlocked} onClick={() => setPage("changes")}>Score changes</button>
    </nav>
    {!unlocked ? <p className="page-hint">Score changes unlocks when the first rebuttal arrives.</p> : null}
    <section id="openings-page" aria-labelledby="openings-tab" hidden={page !== "openings"}>
      <div className="page-intro"><p className="eyebrow">01 / Independent first takes</p><h2>Four opening positions.</h2></div>
      <div className="opening-grid">{view.specialists.map((agent) => <article className="opening-quadrant" key={agent.id} aria-label={`${agent.label} opening`} style={{ "--agent": agent.color } as CSSProperties}>
        <h3><span aria-hidden="true">{agent.icon}</span> {agent.label}</h3>
        <p className="opening-score">{agent.initialScore == null ? <span className="score-fallback">{agent.initialPosition == null ? "Pending" : "Score unavailable"}</span> : <>{agent.initialScore}<small>/{agent.scale}</small></>}</p>
        <p className="opening-position">{agent.initialPosition ?? "Opening not recorded yet"}</p>
      </article>)}</div>
    </section>
    <section id="changes-page" aria-labelledby="changes-tab" hidden={page !== "changes"}>
      <div className="page-intro"><p className="eyebrow">02 / After the challenge</p><h2>Where the scores moved.</h2><p>Choose a specialist’s circle to explore their reasoning.</p></div>
      <section className="console-score-graph" aria-label="Specialist score changes graph">
        {view.specialists.map((agent) => <div className="graph-row" key={agent.id} style={{ "--agent": agent.color } as CSSProperties}>
          <button className="specialist-node" aria-label={`Show ${agent.label} score change`} aria-controls={`change-${agent.id}`} aria-expanded={selected === agent.id} onClick={() => setSelected(agent.id)}><span className="node-circle" aria-hidden="true">{agent.short}</span><span>{agent.label}</span></button>
          <ScoreBars agent={agent} />
        </div>)}
        <p className="graph-note">Each bar uses the specialist’s own score scale.</p>
      </section>
      <div className="specialist-sections">{view.specialists.map((agent) => {
        const targeted = view.challenges.filter((challenge) => challenge.target.id === agent.id);
        const rebuttal = run.messages.find((message) => message.speaker === agent.id && message.stage === "rebuttal");
        return <section className="specialist-change" key={agent.id} style={{ "--agent": agent.color } as CSSProperties}>
          <h3><button aria-expanded={selected === agent.id} aria-controls={`change-${agent.id}`} onClick={() => setSelected(selected === agent.id ? null : agent.id)}><span>{agent.label}</span><span aria-hidden="true">{selected === agent.id ? "−" : "+"}</span></button></h3>
          <div id={`change-${agent.id}`} hidden={selected !== agent.id}>
            <p className="eyebrow">Initial → Final</p><ScoreMove agent={agent} />
            {agent.initialScore == null || agent.finalScore == null ? <p>{agent.movement === "pending" || agent.movement === "none" ? "Final score pending." : "Score unavailable in this run."}</p> : null}
            <h4>Reasoning</h4><p className="specialist-reason">{agent.reason ?? (rebuttal ? "Reasoning unavailable in this contribution." : "Rebuttal not recorded yet.")}</p>
            <h4>Red Team challenge</h4>
            {targeted.length ? targeted.map((challenge) => <article className="targeted-challenge" key={challenge.slot}>
              <blockquote>{challenge.claim ?? "Challenge text unavailable."}</blockquote>
              {challenge.challengeWhy ? <p>{challenge.challengeWhy}</p> : null}
              <h4>Specialist rebuttal</h4><p>{challenge.responsePending ? "Rebuttal not recorded yet." : challenge.response ?? "Rebuttal text unavailable."}</p>
            </article>) : <><p>No targeted Red Team challenge recorded.</p><h4>Specialist rebuttal</h4><p>{rebuttal?.envelope?.summary ?? rebuttal?.body ?? "Rebuttal not recorded yet."}</p></>}
          </div>
        </section>;
      })}</div>
      {/* Preserve the Console's existing Chair verdict presentation. */}
      {run.phase === "complete" ? <>
        <ol className="transcript chair-verdict">{run.messages.filter((message) => message.speaker === "chair" && message.stage === "verdict").map((message) => <li key={message.id}>
          <strong>Committee Chair</strong><span className="message-stage">verdict</span>
          <p className="message-body">{typeof message.envelope?.fields.presentation === "string" ? message.envelope.fields.presentation : message.body}</p>
          {message.envelope?.decision ? <div className="decision"><p>Chair verdict: <strong>{String(message.envelope.fields.displayVerdict ?? message.envelope.decision.verdict)}</strong></p><p>Next steps: {message.envelope.decision.nextSteps.join(" · ")}</p><p>Unresolved risks: {message.envelope.decision.unresolvedRisks.join(" · ")}</p></div> : null}
          {message.envelope?.assumptions.map((claim, i) => <small key={i}>{claim.grounding.replace(/_/g, " ")}: {claim.statement}</small>)}
        </li>)}</ol>
        {demo ? <fieldset className="demo-chair" disabled><legend>Chair conversation is available in live debates.</legend><ChairConversation key={run.id} runId={run.id} /></fieldset> : <ChairConversation key={run.id} runId={run.id} />}
      </> : null}
    </section>
  </div>;
}
