import type { CommitteeView, WhyView } from "./committee-view";

type RadarValues = NonNullable<CommitteeView["radar"]>;

export function Why({ why }: { why: WhyView | null }) {
  if (!why || (!why.report && why.points.length === 0 && !why.risk && why.assumptions.length === 0 && why.changes.length === 0)) return null;
  return <details className="why"><summary>Why</summary>{why.report && <p className="why-report">{why.report}</p>}{why.points.length > 0 && <ol>{why.points.map((point) => <li key={point}>{point}</li>)}</ol>}{why.risk && <p><b>Biggest risk.</b> {why.risk}</p>}{why.assumptions.length > 0 && <ul>{why.assumptions.map((claim) => <li key={`${claim.grounding}-${claim.statement}`}><span>{claim.grounding.replaceAll("_", " ")}</span>{claim.statement}{claim.evidenceNote ? ` — ${claim.evidenceNote}` : ""}</li>)}</ul>}{why.changes.length > 0 && <div>{why.changes.map((change) => <p key={change}>{change}</p>)}</div>}</details>;
}

/** The polygon, with axis labels only when the caller has no legend of its own. */
export function RadarShape({ values, labels = true }: { values: RadarValues; labels?: boolean }) {
  const points = values.map((value, index) => {
    const angle = (Math.PI * 2 * index) / values.length - Math.PI / 2;
    const radius = 44 * (value.value / value.max);
    return `${60 + Math.cos(angle) * radius},${60 + Math.sin(angle) * radius}`;
  }).join(" ");
  const described = values.map((item) => `${item.label} ${item.value} of ${item.max}`).join(", ");
  return <svg viewBox="0 0 120 120" role="img" aria-label={`Chair score radar: ${described}`}><polygon className="radar-grid" points="60,10 110,60 60,110 10,60" /><polygon className="radar-shape" points={points} />{labels ? values.map((item, index) => { const angle = (Math.PI * 2 * index) / values.length - Math.PI / 2; return <text key={item.label} x={60 + Math.cos(angle) * 54} y={60 + Math.sin(angle) * 54} textAnchor="middle">{item.label}</text>; }) : null}</svg>;
}

export function Radar({ values }: { values: RadarValues }) {
  return <div className="radar"><RadarShape values={values} /><div className="radar-key">{values.map((item) => <span key={item.label}>{item.label} <b>{item.value}/{item.max}</b></span>)}</div></div>;
}

export function ConfidenceGauge({ value }: { value: number }) {
  return <div className="gauge"><svg viewBox="0 0 120 68" role="img" aria-label={`Confidence ${value} percent`}><path d="M 17 59 A 43 43 0 0 1 103 59" className="gauge-track" /><path d="M 17 59 A 43 43 0 0 1 103 59" className="gauge-value" pathLength="100" strokeDasharray={`${value} 100`} /></svg><b>{value}%</b><span>Chair confidence</span></div>;
}
