// error-report.mjs - What went wrong for viewers in the last days, from the error reports the app sends
// to Supabase (supabase/errors.sql). Prints a Markdown report: totals by kind, then the most frequent
// errors with how many people they reached and in which versions.
//
//   SUPABASE_URL=https://xyz.supabase.co SUPABASE_SERVICE_ROLE_KEY=... node scripts/error-report.mjs [days]
//
// The reports cannot be read with the public (anon) key, by design. This needs the project's
// service-role key: keep it in a repository secret, never in the app or in the repository.
// Writes the report to stdout, and to $ERROR_REPORT when set.
import { writeFileSync } from 'node:fs';

const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const days = Math.max(1, Number(process.argv[2]) || 7);
const app = process.env.ERROR_REPORT_APP || 'cinestream';

if (!/^(https:\/\/|http:\/\/localhost[:/])/.test(url) || !key) {
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(2);
}

const since = new Date(Date.now() - days * 86_400_000).toISOString();
async function get(path) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000)
  });
  if (!res.ok) throw new Error(`Supabase answered HTTP ${res.status} for ${path.split('?')[0]}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Rows of the last `days`, grouped here rather than through the all-time summary view.
const rows = [];
for (let offset = 0; ; offset += 1000) {
  const page = await get(`app_errors?select=kind,fingerprint,message,occurrences,session_id,user_id,app_version,created_at&app=eq.${app}&created_at=gte.${since}&order=created_at.desc&limit=1000&offset=${offset}`);
  rows.push(...page);
  if (page.length < 1000 || rows.length >= 20000) break;
}

const byKind = new Map();
const byError = new Map();
for (const r of rows) {
  const n = Number(r.occurrences) || 1;
  byKind.set(r.kind, (byKind.get(r.kind) || 0) + n);
  const k = `${r.kind}|${r.fingerprint}`;
  const e = byError.get(k) || { kind: r.kind, message: r.message, count: 0, people: new Set(), versions: new Set(), last: r.created_at };
  e.count += n;
  e.people.add(r.user_id || r.session_id || 'unknown');
  if (r.app_version) e.versions.add(r.app_version);
  if (r.created_at > e.last) e.last = r.created_at;
  byError.set(k, e);
}

const cell = s => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 140);
const top = [...byError.values()].sort((a, b) => b.people.size - a.people.size || b.count - a.count).slice(0, 20);
const total = [...byKind.values()].reduce((a, b) => a + b, 0);
const lines = [
  `## CineStream errors, last ${days} days`,
  '',
  total === 0 ? 'No errors were reported.' : `${total} errors from ${new Set(rows.map(r => r.user_id || r.session_id)).size} people or sessions.`,
  ''
];
if (total > 0) {
  lines.push('| Kind | Errors |', '|---|---|', ...[...byKind].sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${k} | ${n} |`), '');
  lines.push('### Most widespread', '', '| Kind | Error | People | Times | Versions | Last seen |', '|---|---|---|---|---|---|');
  for (const e of top) {
    const versions = [...e.versions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).slice(-3).join(', ');
    lines.push(`| ${e.kind} | ${cell(e.message)} | ${e.people.size} | ${e.count} | ${versions} | ${e.last.slice(0, 10)} |`);
  }
}
const report = lines.join('\n') + '\n';
process.stdout.write(report);
if (process.env.ERROR_REPORT) writeFileSync(process.env.ERROR_REPORT, report);
