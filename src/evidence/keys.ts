import { createHash, hkdfSync } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { AbrError } from '../contracts/types.js';

/**
 * Artifact encryption keys (docs/security-model.md, "Artifacts").
 *
 * Preferred: ABR_ARTIFACT_KEY_FILE names a file holding a 256-bit key (32 raw bytes, 64 hex
 * characters, or base64 of 32 bytes). The file must be outside the data directory and outside the
 * working tree (so it is neither stored next to the ciphertext nor committed), and must not be
 * readable by group or others. Each session gets its own key: HKDF-SHA256(master, salt=session id).
 *
 * Legacy: ABR_ARTIFACT_KEY (a passphrase in the environment) still works but is reported as weaker:
 * environment variables are visible to same-uid processes through /proc, and a passphrase has less
 * entropy than a random key. The production profile refuses it.
 */
export interface ArtifactKey {
  master: Buffer;
  source: 'file' | 'env';
  /** Where it came from, for reports (never the key). */
  description: string;
}

function inside(child: string, parent: string): boolean {
  const c = child.endsWith(sep) ? child : child + sep;
  const p = parent.endsWith(sep) ? parent : parent + sep;
  return c.startsWith(p);
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function parseKeyMaterial(raw: Buffer): Buffer {
  if (raw.length === 32) return raw;
  const s = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) {
    const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return b;
  }
  throw new AbrError('INVALID_CONFIG', 'artifact key file must hold 32 random bytes (raw, 64 hex characters, or base64); generate one with: openssl rand -hex 32', { recoverable: false });
}

export function loadArtifactKey(opts: { dataDir: string; workTree?: string; env?: NodeJS.ProcessEnv }): ArtifactKey | undefined {
  const env = opts.env ?? process.env;
  const file = env.ABR_ARTIFACT_KEY_FILE;
  if (file) {
    if (!existsSync(file)) throw new AbrError('INVALID_CONFIG', `ABR_ARTIFACT_KEY_FILE ${file} does not exist`, { recoverable: false });
    const path = real(file);
    const dataDir = real(opts.dataDir);
    if (inside(path, dataDir)) throw new AbrError('INVALID_CONFIG', 'the artifact key file must not be inside the data directory (it would sit next to the ciphertext it protects)', { recoverable: false });
    const tree = opts.workTree ?? process.cwd();
    if (existsSync(resolve(tree, '.git')) && inside(path, real(tree))) {
      throw new AbrError('INVALID_CONFIG', 'the artifact key file must not be inside the working tree (it could be committed)', { recoverable: false });
    }
    const st = statSync(path);
    if (!st.isFile()) throw new AbrError('INVALID_CONFIG', 'ABR_ARTIFACT_KEY_FILE is not a regular file', { recoverable: false });
    if (st.mode & 0o077) throw new AbrError('INVALID_CONFIG', `artifact key file permissions ${(st.mode & 0o777).toString(8)} are too open; use chmod 600`, { recoverable: false });
    return { master: parseKeyMaterial(readFileSync(path)), source: 'file', description: `key file (${st.size} bytes, mode 600)` };
  }
  const pass = env.ABR_ARTIFACT_KEY;
  if (pass) return { master: createHash('sha256').update(pass).digest(), source: 'env', description: 'ABR_ARTIFACT_KEY environment passphrase (legacy, weaker)' };
  return undefined;
}

/** The per-session key. Compromise of one session's derived key does not expose other sessions. */
export function sessionKey(k: ArtifactKey, sessionId: string): Buffer {
  return Buffer.from(hkdfSync('sha256', k.master, Buffer.from(sessionId), Buffer.from('abr-artifact-v2'), 32));
}
