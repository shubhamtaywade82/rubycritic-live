import React from 'react';

const RATING_COLORS = { A:'#2fd6a3', B:'#a8e05f', C:'#ffc53d', D:'#ff8a3d', E:'#ff5c5c', F:'#ff2e5f' };

export default function Overview({ report }) {
  const mods = report.analysed_modules || [];
  const score = report.score;
  const totalSmells = mods.reduce((a, m) => a + (m.smells?.length || 0), 0);
  const dist = ['A','B','C','D','E','F'].map(r => ({ r, n: mods.filter(m => m.rating === r).length }));
  const hotspots = [...mods].sort((a, b) => (b.complexity || 0) * (b.churn || 0) - (a.complexity || 0) * (a.churn || 0)).slice(0, 8);

  return (
    <div className="view">
      <h1>Quality Overview</h1>
      <div className="score-card">
        <div className="score">{typeof score === 'number' ? score.toFixed(1) : score}</div>
        <div className="rating" style={{ background: RATING_COLORS[ratingOf(score)] }}> {ratingOf(score)} </div>
      </div>
      <div className="kpis">
        <div className="kpi"><b>{mods.length}</b><span>files</span></div>
        <div className="kpi"><b>{totalSmells}</b><span>smells</span></div>
        <div className="kpi"><b>{mods.filter(m => m.rating === 'F' || m.rating === 'E' || m.rating === 'D').length}</b><span>D/E/F files</span></div>
      </div>
      <h2>Rating distribution</h2>
      <div className="segbar">
        {dist.map(d => <div key={d.r} style={{ flex: Math.max(d.n, 0.001), background: RATING_COLORS[d.r] }} title={`${d.r}: ${d.n}`} />)}
      </div>
      <div className="legend">
        {dist.map(d => <span key={d.r} style={{ color: RATING_COLORS[d.r] }}>{d.r}: {d.n}</span>)}
      </div>
      <h2>Refactor-first hotspots (risk = churn × complexity)</h2>
      <table className="tbl">
        <thead><tr><th>File</th><th>Rating</th><th>Complexity</th><th>Churn</th><th>Smells</th></tr></thead>
        <tbody>
          {hotspots.map(m => (
            <tr key={m.path}>
              <td className="path">{m.path}</td>
              <td><span className="badge" style={{ background: RATING_COLORS[m.rating] }}>{m.rating}</span></td>
              <td>{m.complexity}</td>
              <td>{m.churn}</td>
              <td>{m.smells?.length || 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="meta">rubycritic {report.metadata?.rubycritic?.version} · {mods.length} modules</div>
    </div>
  );
}

function ratingOf(score) {
  const s = typeof score === 'number' ? score : parseFloat(score);
  if (s >= 90) return 'A'; if (s >= 75) return 'B'; if (s >= 60) return 'C'; if (s >= 45) return 'D'; if (s >= 30) return 'E'; return 'F';
}