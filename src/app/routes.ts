import type { Place, SourceLocator } from './source.js';

/**
 * Where the project handles "POST /api/orders". By file name for frameworks that route by file,
 * else by the path in the code: `.post('/orders'`, `@app.post("/orders")`, `url === '/api/orders'`.
 */
const isParam = (s: string) => /^(:|\{|<|\[|\*|\$)/.test(s);

/** How many trailing segments of `path` the pattern covers; 0 when it does not match. */
export function covers(pattern: string, path: string): number {
  const p = pattern.replace(/[?#].*$/, '').split('/').filter(Boolean);
  const u = path.split('/').filter(Boolean);
  if (!p.length || p.length > u.length || p.every(isParam)) return 0;
  for (let i = 1; i <= p.length; i++) if (!isParam(p[p.length - i]) && p[p.length - i] !== u[u.length - i]) return 0;
  return p.length;
}

function byFile(file: string): string | undefined {
  const f = file.replace(/\(([^)]*)\)\//g, '');
  let m = /(?:^|\/)app\/(.*?)\/?route\.[cm]?[jt]sx?$/.exec(f) ?? /(?:^|\/)routes\/(.*?)\/?\+server\.[jt]s$/.exec(f);
  if (m) return `/${m[1]}`;
  m = /(?:^|\/)pages\/(api\/.*?)(?:\/index)?\.[cm]?[jt]sx?$/.exec(f) ?? /(?:^|\/)server\/(api\/.*?)(?:\/index)?(?:\.(?:get|post|put|patch|delete))?\.[cm]?[jt]s$/.exec(f);
  return m ? `/${m[1]}` : undefined;
}

export async function findHandler(source: SourceLocator, method: string, url: string, callers: Place[] = []): Promise<Place[]> {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return [];
  }
  const segments = path.split('/').filter(Boolean);
  if (!segments.length) return [];
  const M = method.toUpperCase();
  const names = new RegExp(`\\b(${M}|${M.toLowerCase()}|${M[0]}${M.slice(1).toLowerCase()}(?:Mapping)?|Http${M[0]}${M.slice(1).toLowerCase()})\\b`);
  const others = /\b(get|post|put|patch|delete)\b\s*\(|@(Get|Post|Put|Patch|Delete)|Http(Get|Post|Put|Patch|Delete)/i;
  const found: Array<Place & { score: number }> = [];
  for (const file of await source.files()) {
    if (/(^|\/)(tests?|__tests__|e2e|spec|fixtures|mocks?)\/|\.(test|spec|d)\.|\.(html?|css)$/.test(file)) continue;
    const own = byFile(file);
    if (own !== undefined) {
      const n = covers(own.replace(/\[\[?\.\.\.[^\]]*\]\]?/g, '*'), path);
      if (n === segments.length) {
        const lines = source.read(file)?.split('\n') ?? [];
        let at = lines.findIndex((l) => new RegExp(`export\\b.*\\b${M}\\b`).test(l));
        if (at < 0) at = lines.findIndex((l) => /export default|defineEventHandler/.test(l));
        found.push({ file, line: Math.max(at, 0) + 1, code: lines[Math.max(at, 0)]?.trim(), inProject: true, score: 100 });
      }
      continue;
    }
    const text = source.read(file);
    const last = segments.filter((s) => !/^\d+$|^[0-9a-f-]{16,}$/i.test(s)).pop();
    if (!text || text.length > 1_500_000 || (last && !text.includes(last))) continue;
    const all = text.split('\n');
    all.forEach((l, i) => {
      if (l.length > 1000 || callers.some((c) => c.file === file && c.line === i + 1) || /\bawait\s+[\w.]+\(\s*['"`]/.test(l) || /\bfetch\(|\baxios\b|\bhref=|\bimport\b.*\bfrom\b|^\s*(\/\/|#|\*)/.test(l)) return;
      for (const q of l.matchAll(/(["'`])(?:(?:GET|POST|PUT|PATCH|DELETE) )?(\/?[\w\-./:{}<>[\]*$]+)\1/g)) {
        // Django writes 'orders/<int:id>/' without the first slash.
        if (!q[2].startsWith('/') && !/\bpath\(|\broute|@\w+\(/i.test(l)) continue;
        const n = covers(q[2], path);
        if (!n) continue;
        // The method can stand on the next line: @app.route("/x", \n methods=["POST"]).
        const named = names.test(l) || (!others.test(l) && names.test(all[i + 1] ?? ''));
        if (!named && others.test(l)) continue;
        found.push({ file, line: i + 1, code: l.trim().slice(0, 160), inProject: true, score: (n / segments.length) * 40 + (named ? 15 : 0) + (/=>|function|\bdef\b|@|===?|\bcase\b|,\s*\w+\)?/.test(l) ? 5 : 0) });
      }
    });
  }
  found.sort((a, b) => b.score - a.score);
  const top = found.filter((f, i) => f.score === found[0].score && !found.slice(0, i).some((o) => o.file === f.file && o.line === f.line));
  return top.length <= 2 ? top.map(({ score: _s, ...p }) => p) : [];
}
