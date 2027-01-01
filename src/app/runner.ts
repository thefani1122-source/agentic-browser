import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AbrError } from '../contracts/types.js';
import { sleep } from '../util/ids.js';

export interface ServerLine {
  at: number;
  from: string;
  text: string;
}

export interface AppConfig {
  /** Project directory: where start commands run and source lines are looked up. */
  dir?: string;
  /** Commands that start the app. Default: the "dev", "start" or "serve" script of package.json. */
  start?: string[];
  /** Files another process writes its log to. */
  logs?: string[];
  /**
   * The environment the start commands run with, whole. Default: this process's. A host that holds
   * credentials of its own (a model key, say) passes a copy without them, so the app never sees them.
   */
  env?: NodeJS.ProcessEnv;
  /** How long one step (a click, a screenshot) may take before it times out. Default 15 s. */
  actionTimeoutMs?: number;
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:\/[^\s'"),]*)?/i;

/** Runs the project's own app and keeps what it prints, so that a click can be matched with its server log. */
export class AppRunner {
  readonly lines: ServerLine[] = [];
  private children: Array<{ cmd: string; child: ChildProcess; url?: string; exited?: number | null }> = [];
  private offsets = new Map<string, number>();
  url?: string;

  constructor(readonly config: AppConfig) {
    // However this process ends, the app it started must not stay behind and hold its port.
    process.once('exit', () => this.kill('SIGTERM'));
    for (const f of config.logs ?? []) this.offsets.set(f, statSync(f, { throwIfNoEntry: false })?.size ?? 0);
  }

  get running(): boolean {
    return this.children.some((c) => c.exited === undefined);
  }

  /** Whether there is any server output to show. */
  get watching(): boolean {
    return this.children.length > 0 || this.offsets.size > 0;
  }

  commands(): string[] {
    if (this.config.start?.length) return this.config.start;
    const dir = this.config.dir;
    if (!dir || !existsSync(join(dir, 'package.json'))) return [];
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string>; packageManager?: string };
      const script = ['dev', 'start', 'serve'].find((s) => pkg.scripts?.[s]);
      if (!script) return [];
      const pm = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(dir, 'yarn.lock')) ? 'yarn' : existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock')) ? 'bun' : 'npm';
      return [`${pm} run ${script}`];
    } catch {
      return [];
    }
  }

  private add(from: string, chunk: string): void {
    for (const raw of chunk.split(/\r?\n/)) {
      const text = raw.replace(ANSI, '').trimEnd();
      if (text.trim()) this.lines.push({ at: Date.now(), from, text: text.slice(0, 500) });
    }
    if (this.lines.length > 5000) this.lines.splice(0, 1000);
  }

  /** Start the app if it is not running, and wait until it answers. Returns its address. */
  async start(timeoutMs = 60_000): Promise<string> {
    if (this.running && this.url) return this.url;
    const cmds = this.commands();
    if (!cmds.length) throw new AbrError('NO_APP_COMMAND', 'Nothing to start: no "dev", "start" or "serve" script in package.json', { hint: 'Pass the url of a running app, or start this server with --start "<command>".' });
    this.children = [];
    for (const cmd of cmds) {
      // The command is the operator's (or the project's own script), never the agent's or a page's.
      const child = spawn(cmd, { cwd: this.config.dir, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: { ...(this.config.env ?? process.env), BROWSER: 'none', FORCE_COLOR: '0' } });
      const entry: (typeof this.children)[number] = { cmd, child };
      this.children.push(entry);
      const from = cmds.length > 1 ? cmd : 'server';
      const on = (d: Buffer) => {
        const s = d.toString();
        this.add(from, s);
        entry.url ??= LOCAL_URL.exec(s.replace(ANSI, ''))?.[0].replace(/0\.0\.0\.0|\[::1?\]/, 'localhost').replace(/[.,]$/, '');
      };
      child.stdout!.on('data', on);
      child.stderr!.on('data', on);
      child.on('error', (e) => this.add(from, `could not start: ${e.message}`));
      child.on('close', (code) => {
        entry.exited = code;
        this.add(from, `(exited with code ${code})`);
      });
    }
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      // With several commands the page is served by the one that is not only an API: ask each for HTML.
      const urls = this.children.filter((c) => c.url && c.exited === undefined).map((c) => c.url!);
      const dead = this.children.find((c) => c.exited !== undefined);
      if (dead) {
        await this.stop();
        throw new AbrError('APP_EXITED', `"${dead.cmd}" stopped before the app was reachable`, { hint: [this.tail(12), await this.already()].filter(Boolean).join('\n') });
      }
      if (urls.length === this.children.length || (urls.length && Date.now() > end - timeoutMs + 8000)) {
        let any: string | undefined;
        for (const u of urls) {
          const r = await fetch(u, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
          if (!r) continue;
          await r.body?.cancel().catch(() => undefined);
          any ??= u;
          if (r.ok && /html/.test(r.headers.get('content-type') ?? '')) return (this.url = u);
        }
        if (any) return (this.url = any);
      }
      await sleep(150);
    }
    const out = this.tail(12);
    await this.stop();
    throw new AbrError('APP_NOT_READY', `The app printed no reachable address within ${timeoutMs / 1000} s`, { hint: out || 'It printed nothing.' });
  }

  /** The usual reason a dev server stops at once: it runs already, in another terminal. */
  private async already(): Promise<string> {
    const text = this.lines.slice(-40).map((l) => l.text).join('\n');
    const named = [...text.matchAll(/(?:port|listening on|localhost|127\.0\.0\.1|:::|0\.0\.0\.0)[:\s]*(\d{4,5})\b/gi)].map((m) => Number(m[1]));
    const ports = [...new Set([...named, 3000, 5173, 8080, 8000, 4200, 4321, 5000])].filter((p) => p < 65536).slice(0, 16);
    const live = await Promise.all(
      ports.map(async (p) => {
        const r = await fetch(`http://localhost:${p}/`, { signal: AbortSignal.timeout(1500), headers: { accept: 'text/html' } }).catch(() => undefined);
        await r?.body?.cancel().catch(() => undefined);
        return r ? `http://localhost:${p}/` : undefined;
      }),
    );
    const urls = live.filter(Boolean);
    return urls.length ? `Something answers already at ${urls.join(' and ')}. If that is this app, open that url.` : '';
  }

  tail(n: number): string {
    return this.lines
      .slice(-n)
      .map((l) => l.text)
      .join('\n');
  }

  /** What the server printed since a moment. */
  since(at: number): ServerLine[] {
    for (const [f, from] of this.offsets) {
      const size = statSync(f, { throwIfNoEntry: false })?.size ?? 0;
      if (size > from) {
        const buf = Buffer.alloc(Math.min(size - from, 256 * 1024));
        const fd = openSync(f, 'r');
        readSync(fd, buf, 0, buf.length, size - buf.length);
        closeSync(fd);
        this.add(basename(f), buf.toString('utf8'));
      }
      this.offsets.set(f, size);
    }
    return this.lines.filter((l) => l.at >= at);
  }

  private kill(sig: NodeJS.Signals): void {
    for (const c of this.children) {
      if (c.exited !== undefined || !c.child.pid) continue;
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.child.pid), '/T', '/F']);
        else process.kill(-c.child.pid, sig);
      } catch {
        /* already gone */
      }
    }
  }

  /** Stop what this runner started, with its children. */
  async stop(): Promise<void> {
    this.kill('SIGTERM');
    for (let i = 0; i < 30 && this.children.some((c) => c.exited === undefined); i++) await sleep(100);
    this.kill('SIGKILL');
    this.children = [];
    this.url = undefined;
  }
}
