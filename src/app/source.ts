import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { join, relative, sep } from 'node:path';

/** A place in the project's own source. */
export interface Place {
  file: string;
  line: number;
  /** The line's text, trimmed. */
  code?: string;
  /** False when the file is not in the project directory (or there is none). */
  inProject: boolean;
}

export interface CallFrame {
  url: string;
  line: number;
  column: number;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', 'out', 'coverage', 'target', 'vendor', '__pycache__', '.venv', 'venv']);
export const CODE = /\.(tsx?|jsx?|mjs|cjs|mts|cts|vue|svelte|astro|html?|py|go|rb|php|java|kt|cs|rs|ex|exs)$/;
const LIBRARY = /node_modules|\/@vite|\/@react-refresh|\.vite\/deps|webpack\/|next\/dist|react-dom|polyfill|^node:|extension:/;

/** Files of the project: what git knows, else a walk that skips dependencies and build output. */
export async function projectFiles(root: string): Promise<string[]> {
  const listed = await new Promise<string>((done) =>
    execFile('git', ['-C', root, 'ls-files', '-co', '--exclude-standard'], { maxBuffer: 64 << 20 }, (e, out) => done(e ? '' : out)),
  );
  if (listed) return listed.split('\n').filter((f) => CODE.test(f)).slice(0, 20_000);
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || out.length > 20_000) return;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      const st = statSync(p, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        if (!SKIP_DIRS.has(n) && !n.startsWith('.')) walk(p, depth + 1);
      } else if (st && CODE.test(n)) out.push(relative(root, p).split(sep).join('/'));
    }
  };
  walk(root, 0);
  return out;
}

/** Turns a position in what the browser ran into a position in the project's source. */
export class SourceLocator {
  private scripts = new Map<string, Promise<{ text: string; map?: SourceMap; contents: Map<string, string> } | undefined>>();
  private list?: { at: number; files: Promise<string[]> };

  /** @param fetchText reads a script with the page's cookies. */
  constructor(
    readonly root: string | undefined,
    private fetchText: (url: string) => Promise<string | undefined>,
  ) {}

  files(): Promise<string[]> {
    if (!this.root) return Promise.resolve([]);
    if (!this.list || Date.now() - this.list.at > 15_000) this.list = { at: Date.now(), files: projectFiles(this.root) };
    return this.list.files;
  }

  read(file: string): string | undefined {
    try {
      return this.root ? readFileSync(join(this.root, file), 'utf8') : undefined;
    } catch {
      return undefined;
    }
  }

  /** Scripts change on every edit (hot reload): forget them when a page loads. */
  forget(): void {
    this.scripts.clear();
  }

  private script(url: string) {
    let p = this.scripts.get(url);
    if (!p) {
      p = (async () => {
        const text = await this.fetchText(url);
        if (text === undefined) return undefined;
        const contents = new Map<string, string>();
        const at = [...text.matchAll(/\/[/*][#@]\s*sourceMappingURL=([^\s*'"]+)/g)].pop()?.[1];
        if (!at) return { text, contents };
        const raw = at.startsWith('data:') ? Buffer.from(at.slice(at.indexOf(',') + 1), /;base64/.test(at.slice(0, 80)) ? 'base64' : 'utf8').toString() : await this.fetchText(new URL(at, url).href);
        try {
          type Payload = { sources?: string[]; sourcesContent?: string[]; sections?: Array<{ map: Payload }> };
          const payload = JSON.parse(raw ?? '') as Payload;
          for (const m of payload.sections?.map((s) => s.map) ?? [payload]) m.sources?.forEach((s, i) => m.sourcesContent?.[i] && contents.set(s, m.sourcesContent[i]));
          return { text, map: new SourceMap(payload as unknown as ConstructorParameters<typeof SourceMap>[0]), contents };
        } catch {
          return { text, contents };
        }
      })().catch(() => undefined);
      this.scripts.set(url, p);
    }
    return p;
  }

  /** The project file a URL or source-map path stands for: the one with the longest matching tail. */
  private async match(path: string): Promise<string | undefined> {
    const want = decodeURIComponent(path)
      .replace(/^[a-z-]+:\/\/(\/|[^/]*\/)?/i, '')
      .replace(/[?#].*$/, '')
      .split('/')
      .filter((p) => p && p !== '.' && p !== '..' && !/^\(.*\)$/.test(p));
    if (!want.length) return undefined;
    let best: { f: string; n: number } | undefined;
    let tie = false;
    for (const f of await this.files()) {
      const have = f.split('/').filter((p) => !/^\(.*\)$/.test(p));
      let n = 0;
      while (n < have.length && n < want.length && have[have.length - 1 - n] === want[want.length - 1 - n]) n++;
      if (!n) continue;
      // More of the path in common wins; then the shorter file path.
      if (!best || n > best.n) {
        best = { f, n };
        tie = false;
      } else if (n === best.n) {
        if (have.length < best.f.split('/').length) best = { f, n };
        else tie = true;
      }
    }
    return best && (best.n > 1 || !tie || best.f === want.join('/')) ? best.f : undefined;
  }

  /** The one project file that has this line. */
  private async holding(code: string): Promise<string | undefined> {
    let hit: string | undefined;
    for (const f of await this.files()) {
      if (!this.read(f)?.includes(code)) continue;
      if (hit) return undefined;
      hit = f;
    }
    return hit;
  }

  async place(frame: CallFrame): Promise<Place | undefined> {
    if (!frame.url || LIBRARY.test(frame.url)) return undefined;
    // "webpack-internal:///(app)/./src/x.tsx" and friends name the module itself.
    const script = /^https?:/.test(frame.url) ? await this.script(frame.url) : undefined;
    let { url: source, line } = frame;
    let text = script?.text;
    if (script?.map) {
      const e = script.map.findEntry(frame.line - 1, frame.column - 1) as { originalSource?: string; originalLine?: number };
      if (e.originalSource === undefined || e.originalLine === undefined) return undefined;
      source = e.originalSource;
      line = e.originalLine + 1;
      text = script.contents.get(source);
      if (LIBRARY.test(source)) return undefined;
    }
    const path = /^https?:/.test(source) ? new URL(source).pathname : source;
    let file = await this.match(path === '/' ? 'index.html' : /\.\w+$/.test(path) ? path : `${path}.html`);
    let code = text?.split('\n')[line - 1]?.trim();
    // Served from a template or from a string in the server: find the same line of code.
    if (!file && code && code.length > 15) file = await this.holding(code);
    if (file && code) {
      // A template or a dev server may add lines to an HTML page or strip types: trust the text, not the number.
      const own = this.read(file)?.split('\n') ?? [];
      if (own[line - 1]?.trim() !== code) {
        const at = own.findIndex((l) => l.trim() === code);
        if (at >= 0) line = at + 1;
      }
    } else if (file) code = this.read(file)?.split('\n')[line - 1]?.trim();
    return { file: file ?? path.replace(/^\/+/, '') ?? source, line, code: code && code.length > 200 ? undefined : code, inProject: !!file };
  }

  /** The innermost line of the project's own code in a server's stack trace (Node, Python, Ruby, Go, PHP, Java by file name). */
  async serverPlace(lines: string[]): Promise<Place | undefined> {
    if (!this.root) return undefined;
    const own = new Set(await this.files());
    const roots = [this.root, realpathSync(this.root)].map((r) => r.split(sep).join('/') + '/');
    const found: Place[] = [];
    // Python prints the innermost frame last, the others first.
    const python = lines.some((l) => /Traceback \(most recent call last\)/.test(l));
    for (const l of lines) {
      const m = /File "([^"]+)", line (\d+)/.exec(l) ?? /(?:file:\/\/)?((?:[A-Za-z]:)?[\w@./\\ \-[\]()+]+?\.\w{1,6}):(?:line )?(\d+)/.exec(l);
      if (!m) continue;
      let f = m[1].replace(/\\/g, '/').replace(/^.*\((?=[/.\w])/, '').trim();
      for (const r of roots) if (f.includes(r)) f = f.slice(f.indexOf(r) + r.length);
      f = f.replace(/^\.\//, '');
      if (!own.has(f)) continue;
      const line = Number(m[2]);
      found.push({ file: f, line, code: this.read(f)?.split('\n')[line - 1]?.trim(), inProject: true });
    }
    return python ? found.at(-1) : found[0];
  }

  /** The project's own frames of a call stack, innermost first. */
  async places(stack: CallFrame[] | undefined, max = 3): Promise<Place[]> {
    const out: Place[] = [];
    let served: Place | undefined;
    for (const f of (stack ?? []).slice(0, 25)) {
      const p = await this.place(f).catch(() => undefined);
      if (p && !p.inProject) served ??= p;
      if (!p || (this.root && !p.inProject) || out.some((o) => o.file === p.file && o.line === p.line)) continue;
      out.push(p);
      if (out.length >= max) break;
    }
    return out.length || !served ? out : [served];
  }
}

/** Call frames from the text of a JavaScript stack. */
export function parseStack(stack: string | undefined): CallFrame[] {
  return [...(stack ?? '').matchAll(/((?:https?|webpack-internal|file):\/\/[^\s)]+?):(\d+):(\d+)/g)].map((m) => ({ url: m[1], line: Number(m[2]), column: Number(m[3]) }));
}
