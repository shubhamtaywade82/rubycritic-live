import React, { useEffect, useState } from 'react';
import Overview from './views/Overview.jsx';
import Files from './views/Files.jsx';
import Smells from './views/Smells.jsx';

export default function App() {
  const [report, setReport] = useState(null);
  const [status, setStatus] = useState('connecting');
  const [tab, setTab] = useState('overview');

  useEffect(() => {
    const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${wsProtocol}//${location.host}/ws`);
    ws.onopen = () => setStatus('connected');
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'report') { setReport(msg.report); setStatus('ready'); }
      else if (msg.type === 'status') setStatus(msg.status);
      else if (msg.type === 'error') setStatus('error: ' + msg.message);
    };
    ws.onclose = () => setStatus('disconnected');
    // fallback fetch
    fetch('/api/report').then(r => r.ok ? r.json() : null).then(d => { if (d) setReport(d); }).catch(() => {});
    return () => ws.close();
  }, []);

  const runNow = () => fetch('/api/run', { method: 'POST' });

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">RubyCritic <span className="live">LIVE</span></div>
        <div className="status">
          <span className={`dot ${status}`} /> {status}
        </div>
        <nav className="tabs">
          {['overview','files','smells'].map(t => (
            <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t}</button>
          ))}
        </nav>
        <button className="run" onClick={runNow}>Run now</button>
      </header>
      <main className="content">
        {!report && <div className="empty">Waiting for first analysis…</div>}
        {report && tab === 'overview' && <Overview report={report} />}
        {report && tab === 'files' && <Files report={report} />}
        {report && tab === 'smells' && <Smells report={report} />}
      </main>
    </div>
  );
}