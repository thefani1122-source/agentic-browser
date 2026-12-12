import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactMeta } from '../contracts/types.js';
import { AbrError } from '../contracts/types.js';
import { newId, nowIso, sha256 } from '../util/ids.js';

/**
 * Immutable, per-session artifact store (spec §4.3 I, §8.2). Each artifact is written once, made
 * read-only, hashed (sha256 of the plaintext), and optionally encrypted at rest with AES-256-GCM
 * when ABR_ARTIFACT_KEY is set. Agents receive ids + metadata; bytes are fetched on request.
 */
function keyFromEnv(): Buffer | undefined {
  const raw = process.env.ABR_ARTIFACT_KEY;
  if (!raw) return undefined;
  return createHash('sha256').update(raw).digest();
}

export class ArtifactStore {
  private metas = new Map<string, ArtifactMeta>();
  private totalBytes = 0;
  private readonly key = keyFromEnv();

  constructor(
    private readonly dir: string,
    private readonly sessionId: string,
    private readonly maxBytes: number,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  get bytesUsed(): number {
    return this.totalBytes;
  }

  put(data: Buffer, meta: Omit<ArtifactMeta, 'artifact_id' | 'session_id' | 'bytes' | 'sha256' | 'created_at' | 'encrypted'>): ArtifactMeta {
    if (this.totalBytes + data.length > this.maxBytes) {
      throw new AbrError('ARTIFACT_QUOTA_EXCEEDED', `Session artifact quota of ${this.maxBytes} bytes would be exceeded`, {
        hint: 'Close the session or request smaller captures (viewport screenshot, scoped DOM).',
      });
    }
    const artifact_id = newId('art');
    const full: ArtifactMeta = {
      ...meta,
      artifact_id,
      session_id: this.sessionId,
      bytes: data.length,
      sha256: sha256(data),
      created_at: nowIso(),
      encrypted: !!this.key,
    };
    const path = join(this.dir, `${artifact_id}.bin`);
    let stored = data;
    if (this.key) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', this.key, iv);
      const enc = Buffer.concat([c.update(data), c.final()]);
      stored = Buffer.concat([iv, c.getAuthTag(), enc]);
    }
    writeFileSync(path, stored, { flag: 'wx', mode: 0o400 });
    chmodSync(path, 0o400);
    appendFileSync(join(this.dir, 'index.jsonl'), JSON.stringify(full) + '\n', { mode: 0o600 });
    this.metas.set(artifact_id, full);
    this.totalBytes += data.length;
    return full;
  }

  meta(id: string): ArtifactMeta | undefined {
    return this.metas.get(id);
  }

  list(filter: { kind?: string } = {}): ArtifactMeta[] {
    return [...this.metas.values()].filter((m) => !filter.kind || m.kind === filter.kind);
  }

  read(id: string): { meta: ArtifactMeta; data: Buffer } {
    const meta = this.metas.get(id);
    if (!meta) throw new AbrError('ARTIFACT_NOT_FOUND', `No artifact ${id} in this session`);
    const path = join(this.dir, `${id}.bin`);
    if (!existsSync(path)) throw new AbrError('ARTIFACT_NOT_FOUND', `Artifact ${id} was deleted by retention`);
    let data = readFileSync(path);
    if (meta.encrypted) {
      if (!this.key) throw new AbrError('ARTIFACT_KEY_MISSING', 'Artifact is encrypted but ABR_ARTIFACT_KEY is not set');
      const iv = data.subarray(0, 12);
      const tag = data.subarray(12, 28);
      const d = createDecipheriv('aes-256-gcm', this.key, iv);
      d.setAuthTag(tag);
      data = Buffer.concat([d.update(data.subarray(28)), d.final()]);
    }
    if (sha256(data) !== meta.sha256) throw new AbrError('ARTIFACT_INTEGRITY', `Artifact ${id} failed its integrity check`);
    return { meta, data };
  }
}
