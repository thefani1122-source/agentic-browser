import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { errorText, hiddenError, listValues, shape } from '../../src/agent/findings.js';
import { diff, findLines, type Line } from '../../src/agent/outline.js';
import { covers, findHandler } from '../../src/app/routes.js';
import { parseStack, SourceLocator } from '../../src/app/source.js';
import { OriginPolicy } from '../../src/policy/origin.js';
import type { NetworkRecord } from '../../src/session/session.js';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'abr-src-'));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
}

describe('page diff', () => {
  const l = (t: string, ref?: string): Line => ({ t, ref });
  it('pairs controls by ref, the rest by text, and survives a re-render', () => {
    const d = diff([l('# A'), l('button "Save"', 'e1'), l('link "X"', 'e2'), l('old')], [l('# A'), l('button "Saving" (disabled)', 'e1'), l('link "X"', 'e9'), l('new')]);
    assert.deepEqual(d, { added: ['new'], removed: ['old'], changed: ['button "Save" → button "Saving" (disabled) [e1]'], reordered: false });
  });
  it('finds a control by name, exact before partial, by kind of action', () => {
    const lines: Line[] = [{ t: 'button "Email me"', ref: 'e1', role: 'button', name: 'Email me' }, { t: 'textbox "Email" = ""', ref: 'e2', role: 'textbox', name: 'Email' }, { t: 'button "Email"', ref: 'e3', role: 'button', name: 'Email' }];
    assert.deepEqual(findLines(lines, 'Email', 'fill').map((x) => x.ref), ['e2']);
    assert.deepEqual(findLines(lines, 'button "Email"', 'click').map((x) => x.ref), ['e3']);
    assert.deepEqual(findLines(lines, 'email m', 'click').map((x) => x.ref), ['e1']);
  });
});

describe('backend answers', () => {
  const r = (status: number, body: unknown) => ({ status, response_body: JSON.stringify(body) }) as NetworkRecord;
  it('reads the usual error forms', () => {
    assert.equal(errorText('{"detail":[{"loc":["body","email"],"msg":"field required"}]}'), 'body.email: field required');
    assert.equal(errorText('{"errors":{"email":["is taken"]}}'), 'email: is taken');
    assert.equal(errorText('{"error":{"message":"no"}}'), 'no');
    assert.equal(errorText('<html><style>x{}</style><h1>Bad&nbsp;gateway</h1></html>'), 'Bad gateway');
  });
  it('sees an error behind a 200, and only then', () => {
    assert.ok(hiddenError(r(200, { success: false, message: 'x' })));
    assert.ok(hiddenError(r(200, { data: null, errors: [{ message: 'x' }] })));
    for (const ok of [{ error: null }, { errors: [] }, { status: 'ok' }, { error: '' }, [1]]) assert.equal(hiddenError(r(200, ok)), undefined);
    assert.equal(hiddenError(r(500, { success: false })), undefined);
  });
  it('shapes and list values', () => {
    assert.equal(shape({ id: 1, items: [{ a: 1 }, { a: 2 }] }), '{id, items: [2 × {a}]}');
    assert.deepEqual(listValues({ items: [{ id: 'x1', name: 'Pen', created_at: '2026-01-01' }] }), { key: 'items', count: 1, values: ['Pen'] });
    assert.equal(listValues({ a: [{ n: 'x' }], b: [{ n: 'y' }] }), undefined);
  });
});

describe('source lines', () => {
  it('follows a source map to the project file', async () => {
    const code = 'interface A { a: number }\n\ntype B = A;\nexport function go(b: B) {\n  return fetch("/api/go", { body: String(b.a) });\n}\n';
    const root = project({ 'src/go.ts': code });
    const js = ts.transpileModule(code, { fileName: 'go.ts', compilerOptions: { inlineSourceMap: true, inlineSources: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
    const line = js.split('\n').findIndex((x) => x.includes('fetch(')) + 1;
    const s = new SourceLocator(root, async () => js);
    const [p] = await s.places([{ url: 'http://localhost:1/node_modules/x.js', line: 1, column: 1 }, { url: 'http://localhost:1/src/go.ts', line, column: js.split('\n')[line - 1].indexOf('fetch') + 1 }]);
    assert.equal(`${p.file}:${p.line}`, 'src/go.ts:5');
    assert.match(p.code!, /^return fetch/);
  });
  it('finds the line of a script inside a template', async () => {
    const root = project({ 'views/home.erb': '<%= x %>\n<script>\n  fetch("/api/list").then(render)\n</script>\n' });
    const s = new SourceLocator(root, async () => '<script>\n  fetch("/api/list").then(render)\n</script>');
    // .erb is not a code file it reads: it says what the browser ran and does not invent a file.
    assert.equal((await s.places([{ url: 'http://localhost:1/', line: 2, column: 3 }]))[0].inProject, false);
  });
  it('reads server traces of Node and Python', async () => {
    const s = new SourceLocator(project({ 'server/a.js': 'x\ny\n', 'app/b.py': '1\n2\n3\n' }), async () => undefined);
    assert.equal((await s.serverPlace(['TypeError: x', `    at f (file://${s.root}/server/a.js:2:5)`, '    at g (node:http:1:1)']))?.line, 2);
    assert.equal((await s.serverPlace(['Traceback (most recent call last):', `  File "${s.root}/app/b.py", line 1, in x`, `  File "${s.root}/app/b.py", line 3, in y`]))?.line, 3);
  });
  it('parses stacks', () => assert.deepEqual(parseStack('Error\n at f (http://h:1/a.js?t=2:3:4)'), [{ url: 'http://h:1/a.js?t=2', line: 3, column: 4 }]));
});

describe('routes', () => {
  it('matches parameters and mounted routers, not prefixes', () => {
    assert.equal(covers('/api/orders/:id', '/api/orders/7'), 3);
    assert.equal(covers('/orders', '/api/orders'), 1);
    assert.equal(covers('/orders', '/api/orders/7'), 0);
    assert.equal(covers('/:id', '/api/orders/7'), 0);
  });
  it('finds the handler in several frameworks', async () => {
    const root = project({
      'web/client.ts': "export const load = () => fetch('/api/users/1');\n",
      'api/users.ts': "router.get('/users/:id', show);\nrouter.delete('/users/:id', destroy);\n",
      'svc/main.py': '@app.post("/api/pay")\ndef pay(): ...\n',
      'app/api/(shop)/cart/[id]/route.ts': '\nexport async function PATCH() {}\n',
      'src/Order.java': '  @PostMapping("/api/ship")\n',
    });
    const s = new SourceLocator(root, async () => undefined);
    const at = async (m: string, p: string) => (await findHandler(s, m, `http://localhost${p}`)).map((x) => `${x.file}:${x.line}`);
    assert.deepEqual(await at('GET', '/api/users/1'), ['api/users.ts:1']);
    assert.deepEqual(await at('DELETE', '/api/users/1'), ['api/users.ts:2']);
    assert.deepEqual(await at('POST', '/api/pay'), ['svc/main.py:1']);
    assert.deepEqual(await at('PATCH', '/api/cart/9'), ['app/api/(shop)/cart/[id]/route.ts:2']);
    assert.deepEqual(await at('POST', '/api/ship'), ['src/Order.java:1']);
    assert.deepEqual(await at('GET', '/api/nothing'), []);
  });
});

describe('this machine', () => {
  it('is open to the agent tools, the rest of the private network is not', () => {
    const p = new OriginPolicy({ allowed_origins: ['*'], block_private_network: true, subresources: 'allow_public', allow_loopback: true });
    assert.equal(p.checkSync('http://localhost:5173/', 'navigation')?.allowed, true);
    assert.equal(p.checkSync('http://[::1]:5173/', 'navigation')?.allowed, true);
    assert.equal(p.checkSync('http://192.168.1.1/', 'navigation')?.allowed, false);
    assert.equal(p.checkSync('http://169.254.169.254/', 'navigation')?.allowed, false);
  });
});
