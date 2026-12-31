// One file with everything but Playwright, for the plugin: a plugin is installed by copying it from git.
import { readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
for (const f of ['plugin/.claude-plugin/plugin.json', 'src/version.ts']) if (!readFileSync(f, 'utf8').includes(`'${version}'`) && !readFileSync(f, 'utf8').includes(`"${version}"`)) throw new Error(`${f} does not say ${version}`);

const r = await build({
  entryPoints: ['src/interfaces/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  legalComments: 'none',
  external: ['playwright', 'playwright/package.json', 'pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module';\nconst require = __cr(import.meta.url);" },
  write: false,
});
const text = r.outputFiles[0].text;
if (process.argv.includes('--check')) {
  if (readFileSync('plugin/dist/abr.mjs', 'utf8') !== text) {
    console.error('plugin/dist/abr.mjs is out of date: npm run bundle');
    process.exit(1);
  }
} else writeFileSync('plugin/dist/abr.mjs', text);
console.log(`plugin/dist/abr.mjs ${(text.length / 1024).toFixed(0)} KB`);
