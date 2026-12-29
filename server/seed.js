// Convert a rubycritic report.json into the workbench's SEED DATA JS block.

const RATING_SCORE = { A: 95, B: 82, C: 67, D: 52, E: 37, F: 20 };

function sevFor(type) {
  const t = String(type || '').toLowerCase();
  if (/complex|cyclomatic|complexity/.test(t)) return 'high';
  if (/smell|envy|clump|duplicate/.test(t)) return 'medium';
  if (/variable|nil|instance/.test(t)) return 'low';
  return 'medium';
}

export function buildSeedData(report) {
  const mods = (report && report.analysed_modules) || [];
  const score = typeof report.score === 'number' ? report.score : parseFloat(report.score) || 0;
  const version = (report.metadata && report.metadata.rubycritic && report.metadata.rubycritic.version) || '5.0.0';

  const files = mods.map((m) => {
    const rating = m.rating || 'C';
    const flog = m.complexity || 0;
    const churn = m.churn || 0;
    const smells = (m.smells || []).length;
    const methods = m.methods_count || 0;
    return [m.path, RATING_SCORE[rating] || 60, flog, flog, smells, churn, 0, methods, false, rating];
  });

  const smells = [];
  mods.forEach((m) => {
    (m.smells || []).forEach((s) => {
      const type = s.type || 'Smell';
      const loc = (s.locations && s.locations[0]) || {};
      smells.push({
        id: 'sm' + smells.length,
        fileId: null,
        path: m.path,
        type,
        method: (s.context || type).split('::').pop(),
        line: loc.line || 1,
        sev: sevFor(type),
        msg: s.message || ('#' + (s.context || type) + ' — ' + type),
        fp: 'fp' + smells.length,
      });
    });
  });

  const smellTypes = {};
  const seenTypes = new Set();
  smells.forEach((s) => {
    if (!seenTypes.has(s.type)) {
      seenTypes.add(s.type);
      smellTypes[s.type] = { sev: s.sev, msg: (m) => '#' + m + ' — ' + s.type };
    }
  });

  const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const trend = [[today, score]];
  const clusters = [];
  const nativeSeed = [];
  const repoName = process.env.PROJECT_NAME || 'project';

  const js = `
const RATING_COLORS = { A:'#2fd6a3', B:'#a8e05f', C:'#ffc53d', D:'#ff8a3d', E:'#ff5c5c', F:'#ff2e5f' };
function ratingOf(score){ for (const [t, r] of [[90,'A'],[75,'B'],[60,'C'],[45,'D'],[30,'E'],[0,'F']]) if (score >= t) return r; return 'F'; }
const REPO = { name:'${repoName}', branch:'main', rev:'HEAD', baselineRev:'HEAD', baselineDate:'' };
const PROVIDER = { name:'rubycritic', version:'${version}', ruby:'', reek:'-', flay:'-', flog:'-', durationMs:0, exitCode:0, reportDir:'~/.rfe-live/reports' };
const CURRENT_SCORE = ${score}, BASELINE_SCORE = ${score};
const FILES = ${JSON.stringify(files)}.map(a => ({ path:a[0], score:a[1], flog:a[2], cyc:a[3], smellCount:a[4], churn:a[5], loc:a[6], methods:a[7], changed:a[8], prevRating:a[9], rating:ratingOf(a[1]), id: (a[0]).slice(0,8) }));
const fileByPath = {}; FILES.forEach(f => fileByPath[f.path] = f);
const shortName = p => p.split('/').pop();
const baseName = p => shortName(p).replace('.rb','');
const dirName = p => p.slice(0, p.length - shortName(p).length);
const riskOf = f => Math.round(f.churn * f.flog);
const MAX_RISK = Math.max(1, ...FILES.map(riskOf));
const FEATURES = {};
function featuresOf(path){ return []; }
const EDGES = [];
function callersOf(path){ return []; }
function depsOf(path){ return []; }
function impactOf(path){ return { dependents:[], features:[] }; }
function kindOf(path){ if (path.includes('/controllers/')) return 'controller'; if (path.includes('/models/')) return 'model'; if (path.includes('/jobs/')) return 'job'; if (path.includes('/mailers/')) return 'mailer'; if (path.includes('/lib/')) return 'lib'; if (path.includes('/serializers/')) return 'serializer'; return 'service'; }
const KIND_COLORS = { controller:'#3fb6ff', model:'#a8e05f', job:'#ffb020', service:'#ff2e5f', lib:'#8b5cf6', mailer:'#22d3ee', serializer:'#ff4ecd' };
const SMELL_TYPES = ${JSON.stringify(smellTypes)};
const CAT_PALETTE = ['#ff2e5f','#ff4ecd','#8b5cf6','#3fb6ff','#ffb020','#ff8a3d','#a8e05f','#2fd6a3','#22d3ee','#ff5c5c','#c084fc','#fda4af'];
const HAND_SMELLS = {};
const METHOD_POOLS = {};
const GENERIC_METHODS = { service:['call','process','build','validate','execute','transform'] };
function methodsOf(f){ return [{ name:'call', line:1, flog: f.flog }]; }
const ALL_SMELLS = ${JSON.stringify(smells)};
const smellsOf = path => ALL_SMELLS.filter(s => s.path === path);
const SEV_COLORS = { high:'#ff2e5f', medium:'#ffb020', low:'#3fb6ff' };
const CLUSTERS = ${JSON.stringify(clusters)};
const TOTAL_DUP_MASS = 0;
function clustersOf(path){ return []; }
function dupMassOf(path){ return 0; }
const TREND = ${JSON.stringify(trend)}.map((t, i) => ({ date:t[0], score:t[1], commit:'live', baseline:i === 0 }));
const NATIVE_SEED = ${JSON.stringify(nativeSeed)};
`;

  return js;
}