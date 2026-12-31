import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AbrError } from '../contracts/types.js';

type Playwright = typeof import('playwright');

/** The version this runtime is tested with; package.json allows newer ones. */
export const PLAYWRIGHT_VERSION = '1.63.0';
const home = (): string => process.env.ABR_HOME ?? join(homedir(), '.abr');

let loaded: Promise<Playwright> | undefined;

function run(cmd: string, args: string[], what: string): Promise<void> {
  process.stderr.write(`abr: ${what} (first use only)\n`);
  return new Promise((done, fail) =>
    execFile(cmd, args, { timeout: 10 * 60_000, maxBuffer: 16 << 20, shell: process.platform === 'win32' && cmd === 'npm' }, (e, _out, err) =>
      e ? fail(new AbrError('SETUP_FAILED', `${what} failed: ${(err || e.message).trim().split('\n').slice(-2).join(' ')}`, { hint: `Run it by hand: ${cmd} ${args.join(' ')}` })) : done(),
    ),
  );
}

/**
 * Playwright, from node_modules, or (as an installed plugin, which is one bundled file) from
 * ~/.abr, where it is put on first use. Loaded late, so that the server answers its client at once.
 */
export function playwright(): Promise<Playwright> {
  loaded ??= (async () => {
    try {
      return await import('playwright');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw e;
    }
    const at = join(home(), 'node_modules', 'playwright', 'index.mjs');
    if (!existsSync(at)) {
      await mkdir(home(), { recursive: true });
      await run('npm', ['install', '--prefix', home(), '--no-audit', '--no-fund', '--no-save', `playwright@${PLAYWRIGHT_VERSION}`], 'Installing Playwright');
    }
    return (await import(pathToFileURL(at).href)) as Playwright;
  })();
  loaded.catch(() => (loaded = undefined));
  return loaded;
}

/** ABR_BROWSER, else Playwright's own Chromium, else a Chrome on this computer, else Chromium is downloaded. */
export async function chromiumPath(pw: Playwright): Promise<string | undefined> {
  if (process.env.ABR_BROWSER) return process.env.ABR_BROWSER;
  if (existsSync(pw.chromium.executablePath())) return undefined;
  const chrome = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
  ].find((p) => existsSync(p));
  if (chrome) return chrome;
  let cli = join(home(), 'node_modules', 'playwright', 'cli.js');
  if (!existsSync(cli)) cli = join(createRequire(import.meta.url).resolve('playwright/package.json'), '..', 'cli.js');
  await run(process.execPath, [cli, 'install', 'chromium'], 'Downloading Chromium');
  return undefined;
}
