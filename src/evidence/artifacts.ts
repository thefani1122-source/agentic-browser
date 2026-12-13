import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactMeta } from '../contracts/types.js';
import { AbrError } from '../contracts/types.js';
import { newId, nowIso, sha256 } from '../util/ids.js';
import { loadArtifactKey, sessionKey, type ArtifactKey } from './keys.js';

/**
 * Immutable, per-session artifact store (spec §4.3 I, §8.2; docs/security-model.md, "Artifacts").
 * Each artifact is written once, made read-only and hashed (sha256 of the plaintext). With an
 * artifact key (keys.ts) the bytes are encrypted at rest with AES-256-GCM under a per-session key,
 * with the session and artifact ids as additional authenticated data, so a file swapped between
 * artifacts or sessions fails to decrypt. Every read verifies authenticity (GCM) and the plaintext
 * hash before returning anything. Agents receive ids + metadata; bytes are fetched on request.
 *
 * Not encrypted: the metadata index (kind, mime, size, hash, redacted URL, description), which is
 * needed to list artifacts without the key.
 */
const MAGIC = Buffer.from('ABR2');

export class ArtifactStore {
  private metas = new Map<string, ArtifactMeta>();
  private totalBytes = 0;
  private readonly key?: Buffer;
  private readonly legacyKey?: Buffer;

  constructor(
    private readonly dir: string,
    private readonly sessionId: string,
    private readonly maxBytes: number,
    /**
     * The master key. Omitted: resolved from the environment (ABR_ARTIFACT_KEY_FILE / ABR_ARTIFACT_KEY),
     * so a store is never silently unencrypted when a key is configured. null: explicitly no key.
     */
    master?: ArtifactKey | null,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (master === undefined) master = loadArtifactKey({ dataDir: dir });
    if (master) {
      this.key = sessionKey(master, sessionId);
      if (master.source === 'env') this.legacyKey = master.master;
    }
  }

  get encrypted(): boolean {
    return !!this.key;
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
      c.setAAD(this.aad(artifact_id));
      const enc = Buffer.concat([c.update(data), c.final()]);
      stored = Buffer.concat([MAGIC, iv, c.getAuthTag(), enc]);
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
      if (!this.key) throw new AbrError('ARTIFACT_KEY_MISSING', 'Artifact is encrypted but no artifact key is configured');
      try {
        if (data.subarray(0, 4).equals(MAGIC)) {
          const d = createDecipheriv('aes-256-gcm', this.key, data.subarray(4, 16));
          d.setAAD(this.aad(id));
          d.setAuthTag(data.subarray(16, 32));
          data = Buffer.concat([d.update(data.subarray(32)), d.final()]);
        } else {
          // Format v1 (before per-session keys): iv | tag | ciphertext under the passphrase hash.
          if (!this.legacyKey) throw new Error('legacy format needs the legacy key');
          const d = createDecipheriv('aes-256-gcm', this.legacyKey, data.subarray(0, 12));
          d.setAuthTag(data.subarray(12, 28));
          data = Buffer.concat([d.update(data.subarray(28)), d.final()]);
        }
      } catch {
        throw new AbrError('ARTIFACT_INTEGRITY', `Artifact ${id} failed authentication: it was modified, moved from another artifact, or the key is wrong`);
      }
    }
    if (sha256(data) !== meta.sha256) throw new AbrError('ARTIFACT_INTEGRITY', `Artifact ${id} failed its integrity check`);
    return { meta, data };
  }

  private aad(artifactId: string): Buffer {
    return Buffer.from(`abr-artifact:${this.sessionId}:${artifactId}`);
  }
}
