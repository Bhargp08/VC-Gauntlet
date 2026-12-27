import type { AgentView } from "./committee-view";

export function ScoreMove({ agent }: { agent: AgentView }) {
  if (agent.movement === "pending") return <span className="position-move">Revision pending</span>;
  if (agent.initialScore == null || agent.finalScore == null) {
    if (!agent.initialPosition && !agent.finalPosition) return <span className="position-move">Score unavailable</span>;
    return <span className="position-move">{agent.initialPosition ?? "—"} → {agent.finalPosition ?? agent.initialPosition ?? "—"}</span>;
  }
  const delta = agent.delta ?? 0;
  return <span className={`score-move ${delta === 0 ? "flat" : delta > 0 ? "up" : "down"}`}>{agent.initialScore} <b>→</b> {agent.finalScore} <em>{delta === 0 ? "—" : delta > 0 ? "↑" : "↓"}</em><small>/{agent.scale}</small></span>;
}

/** A position the Red Team named for revision, drawn on the bar without implying a new score. */
export type BarMarker = { position: number; label: string };

function Track({ agent, score, marker }: { agent: AgentView; score: number; marker?: BarMarker | null }) {
  const pct = Math.max(0, Math.min(100, (score / agent.scale) * 100));
  return <i>{marker && marker.position <= agent.scale ? <span className="bar-tick" style={{ left: `${Math.max(0, Math.min(100, (marker.position / agent.scale) * 100))}%` }} title={marker.label} aria-hidden="true" /> : null}<b style={{ width: `${pct}%` }} /></i>;
}

/** The Red Team deduction ledger reasons shown under the provisional score, when one exists. */
function LedgerReasons({ agent }: { agent: AgentView }) {
  if (agent.ledgerEntries.length === 0) return null;
  return (
    <ul className="ledger-reasons">
      {agent.ledgerEntries.map((entry) => (
        <li key={entry.id} className={entry.recovered ? "recovered" : "unrecovered"}>
          <span className="flaw-type">{entry.flawType.replaceAll("_", " ")}</span>
          {entry.points > 0 && <span className="points">-{entry.points}</span>}
          <span className="outcome">{entry.recovered ? "recovered" : "unrecovered"}</span>
        </li>
      ))}
    </ul>
  );
}

export function ScoreBars({ agent, marker }: { agent: AgentView; marker?: BarMarker | null }) {
  if (agent.initialScore == null || agent.finalScore == null) {
    return <div className="fallback-score">{agent.initialScore != null && <strong>{agent.initialScore}/{agent.scale}</strong>}<ScoreMove agent={agent} />{agent.movement === "pending" ? <small>Final score is not in yet</small> : <small>Score unavailable in this run</small>}</div>;
  }
  return (
    <div className="score-bars">
      <div><span>Initial</span><Track agent={agent} score={agent.initialScore} marker={marker} /><strong>{agent.initialScore}/{agent.scale}</strong></div>
      {agent.provisionalScore != null && (
        <div className="provisional-row">
          <span>Provisional</span><Track agent={agent} score={agent.provisionalScore} marker={marker} /><strong>{agent.provisionalScore}/{agent.scale}</strong>
        </div>
      )}
      <div><span>Final</span><Track agent={agent} score={agent.finalScore} marker={marker} /><strong>{agent.finalScore}/{agent.scale}</strong></div>
      <ScoreMove agent={agent} />
      <LedgerReasons agent={agent} />
    </div>
  );
}
