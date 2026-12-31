import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

/**
 * Origin / network policy (spec §11.3).
 *
 * allowed_origins entries:
 *   "*"                       any public origin (private/loopback still denied unless listed)
 *   "https://app.example.com" exact origin (scheme + host + port)
 *   "https://*.example.com"   any subdomain (and the apex) on that scheme
 *   "http://127.0.0.1:3000"   explicit local dev endpoint (allows that private origin)
 */
export interface OriginPolicyConfig {
  allowed_origins: string[];
  /** Deny private/loopback/link-local addresses unless the origin is explicitly listed. Default true. */
  block_private_network: boolean;
  /** Subresources (images, scripts, XHR) to non-listed public origins: allowed or denied. Navigations are always checked. */
  subresources: 'allow_public' | 'same_as_navigation';
  /** The user's own machine (localhost, 127.0.0.1, ::1; any port) counts as allowed. For testing apps under development. */
  allow_loopback?: boolean;
}

export interface OriginDecision {
  allowed: boolean;
  reason: string;
}

const ALWAYS_DENIED_HOSTS = new Set([
  '169.254.169.254', // AWS/GCP/Azure/OpenStack metadata
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200', // Alibaba metadata
  'fd00:ec2::254', // AWS IMDS IPv6
  '[fd00:ec2::254]',
]);

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const PASSIVE_SCHEMES = new Set(['data:', 'blob:', 'about:']);

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ip.split('.').map(Number);
    return (
      p[0] === 10 ||
      p[0] === 127 ||
      p[0] === 0 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
      p[0] >= 224
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true; // link-local
    if (s.startsWith('fc') || s.startsWith('fd')) return true; // ULA
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return false;
}

function stripBrackets(h: string): string {
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

export function hostIsLocalName(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

/** Exact-match check of a URL against one allow-list entry. */
export function matchesOriginEntry(url: URL, entry: string): boolean {
  if (entry === '*') return false; // handled separately
  let pattern: URL;
  const wildcard = entry.includes('://*.');
  try {
    pattern = new URL(wildcard ? entry.replace('://*.', '://') : entry);
  } catch {
    return false;
  }
  const scheme = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol;
  if (pattern.protocol !== scheme) return false;
  const port = url.port || (scheme === 'https:' ? '443' : '80');
  const pport = pattern.port || (pattern.protocol === 'https:' ? '443' : '80');
  if (port !== pport) return false;
  const host = url.hostname.toLowerCase();
  const phost = pattern.hostname.toLowerCase();
  if (wildcard) return host === phost || host.endsWith('.' + phost);
  return host === phost;
}

/** localhost, *.localhost, 127.0.0.0/8 and ::1. Not the rest of the private network. */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = stripBrackets(new URL(rawUrl).hostname.toLowerCase());
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  } catch {
    return false;
  }
}

export class OriginPolicy {
  private dnsCache = new Map<string, { privateAddr: boolean; at: number }>();

  constructor(public readonly config: OriginPolicyConfig) {}

  isExplicitlyListed(url: URL): boolean {
    return this.config.allowed_origins.some((e) => matchesOriginEntry(url, e));
  }

  get allowsAnyPublic(): boolean {
    return this.config.allowed_origins.includes('*');
  }

  /**
   * Synchronous checks that do not need DNS. Returns undefined when DNS resolution is still needed
   * to decide (public hostname under a "*" policy with private-network blocking).
   */
  checkSync(rawUrl: string, kind: 'navigation' | 'subresource'): OriginDecision | undefined {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'invalid URL' };
    }
    if (PASSIVE_SCHEMES.has(url.protocol)) {
      if (url.protocol === 'about:' && !['about:blank', 'about:srcdoc'].includes(url.href)) {
        return { allowed: false, reason: `browser-internal URL ${url.href} is not allowed` };
      }
      return { allowed: true, reason: 'inline/passive scheme' };
    }
    if (!ALLOWED_SCHEMES.has(url.protocol)) {
      return { allowed: false, reason: `scheme ${url.protocol} is not allowed by policy` };
    }
    const host = stripBrackets(url.hostname.toLowerCase());
    if (ALWAYS_DENIED_HOSTS.has(host)) return { allowed: false, reason: 'cloud metadata endpoint is always denied' };
    if (this.isExplicitlyListed(url)) return { allowed: true, reason: 'origin is on the allow-list' };

    if (this.config.allow_loopback && isLoopbackUrl(rawUrl)) return { allowed: true, reason: 'app on this machine' };

    const privateHost = (isIP(host) && isPrivateAddress(host)) || hostIsLocalName(host);
    if (privateHost && this.config.block_private_network) {
      return { allowed: false, reason: `private/loopback address ${host} is not on the allow-list` };
    }
    if (!this.allowsAnyPublic) {
      if (kind === 'navigation' || this.config.subresources === 'same_as_navigation') {
        return { allowed: false, reason: `origin ${url.origin} is not on the allow-list` };
      }
      // Subresource to an unlisted origin while subresources: allow_public — still must be public.
    }
    if (isIP(host)) return { allowed: true, reason: 'public IP literal' };
    if (!this.config.block_private_network) return { allowed: true, reason: 'private network blocking disabled' };
    return undefined; // needs DNS
  }

  /** Full check including DNS resolution of hostnames (mitigates hostnames that point at private ranges). */
  async check(rawUrl: string, kind: 'navigation' | 'subresource'): Promise<OriginDecision> {
    const sync = this.checkSync(rawUrl, kind);
    if (sync) return sync;
    const host = new URL(rawUrl).hostname.toLowerCase();
    const cached = this.dnsCache.get(host);
    let privateAddr: boolean;
    if (cached && Date.now() - cached.at < 60_000) {
      privateAddr = cached.privateAddr;
    } else {
      try {
        const addrs = await lookup(host, { all: true });
        privateAddr = addrs.some((a) => isPrivateAddress(a.address) || ALWAYS_DENIED_HOSTS.has(a.address));
      } catch {
        // Unresolvable here; the browser will fail the request itself. Do not block on our own DNS failure.
        privateAddr = false;
      }
      this.dnsCache.set(host, { privateAddr, at: Date.now() });
    }
    if (privateAddr) return { allowed: false, reason: `${host} resolves to a private address` };
    return { allowed: true, reason: 'public origin' };
  }
}
