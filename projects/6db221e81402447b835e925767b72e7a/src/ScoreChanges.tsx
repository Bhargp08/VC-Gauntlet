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

function Track({ agent, score }: { agent: AgentView; score: number }) {
  const pct = Math.max(0, Math.min(100, (score / agent.scale) * 100));
  return <i><b style={{ width: `${pct}%` }} /></i>;
}

export function ScoreBars({ agent }: { agent: AgentView }) {
  if (agent.initialScore == null || agent.finalScore == null) {
    return <div className="fallback-score">{agent.initialScore != null && <strong>{agent.initialScore}/{agent.scale}</strong>}<ScoreMove agent={agent} />{agent.movement === "pending" ? <small>Final score is not in yet</small> : <small>Score unavailable in this run</small>}</div>;
  }
  return <div className="score-bars"><div><span>Initial</span><Track agent={agent} score={agent.initialScore} /><strong>{agent.initialScore}/{agent.scale}</strong></div><div><span>Final</span><Track agent={agent} score={agent.finalScore} /><strong>{agent.finalScore}/{agent.scale}</strong></div><ScoreMove agent={agent} /></div>;
}
