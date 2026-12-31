import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('the installed plugin starts where there is no node_modules', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-plugin-'));
  const client = new Client({ name: 't', version: '1' });
  try {
    cpSync('plugin', dir, { recursive: true });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, 'dist/abr.mjs'), 'mcp'], cwd: dir }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['act', 'check', 'close', 'inspect', 'look', 'open']);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
