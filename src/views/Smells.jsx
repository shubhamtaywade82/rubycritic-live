import React, { useState } from 'react';

export default function Smells({ report }) {
  const [q, setQ] = useState('');
  const [sev, setSev] = useState('all');
  const all = [];
  (report.analysed_modules || []).forEach(m => (m.smells || []).forEach(s => all.push({ ...s, file: m.path })));
  const filtered = all.filter(s => {
    if (sev !== 'all' && s.type !== sev) return false;
    if (q && !(s.file + ' ' + s.type + ' ' + (s.message || '')).toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  });
  const types = [...new Set(all.map(s => s.type))];

  return (
    <div className="view">
      <h1>Code Smells <span className="count">({filtered.length} of {all.length})</span></h1>
      <div className="filters">
        <input className="search" placeholder="Search…" value={q} onChange={e => setQ(e.target.value)} />
        <select value={sev} onChange={e => setSev(e.target.value)}>
          <option value="all">All types</option>
          {types.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      <div className="smell-list">
        {filtered.slice(0, 200).map((s, i) => (
          <div key={i} className="smell-row">
            <span className="type">{s.type}</span>
            <span className="loc">{s.file}{s.locations?.[0]?.line ? ':' + s.locations[0].line : ''}</span>
            <span className="msg">{s.message}</span>
            <span className={`status ${s.status}`}>{s.status}</span>
          </div>
        ))}
      </div>
      {filtered.length > 200 && <div className="more">Showing 200 of {filtered.length}</div>}
    </div>
  );
}