import React, { useState } from 'react';

const RATING_COLORS = { A:'#2fd6a3', B:'#a8e05f', C:'#ffc53d', D:'#ff8a3d', E:'#ff5c5c', F:'#ff2e5f' };

export default function Files({ report }) {
  const [q, setQ] = useState('');
  const mods = (report.analysed_modules || []).filter(m =>
    !q || m.path.toLowerCase().includes(q.toLowerCase())
  ).sort((a, b) => (b.complexity || 0) - (a.complexity || 0));

  return (
    <div className="view">
      <h1>Analyzed Files <span className="count">({mods.length})</span></h1>
      <input className="search" placeholder="Filter by path…" value={q} onChange={e => setQ(e.target.value)} />
      <table className="tbl">
        <thead><tr><th>File</th><th>Rating</th><th>Complexity</th><th>Churn</th><th>Duplication</th><th>Smells</th></tr></thead>
        <tbody>
          {mods.map(m => (
            <tr key={m.path}>
              <td className="path">{m.path}</td>
              <td><span className="badge" style={{ background: RATING_COLORS[m.rating] }}>{m.rating}</span></td>
              <td>{m.complexity}</td>
              <td>{m.churn}</td>
              <td>{m.duplication}</td>
              <td>{m.smells?.length || 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}