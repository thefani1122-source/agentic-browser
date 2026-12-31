import { classifyIp, isIpLiteral, isLocalName } from './ip.js';
import { SystemResolver, type HostResolver } from './network.js';

/**
 * Origin evaluator (spec §11.3; docs/security-model.md "Network boundary").
 *
 * It evaluates an EFFECTIVE policy: the intersection computed by policy/network.ts from the
 * server policy, operator task grants and the agent request. It never widens anything itself.
 *
 * allowed_origins entries:
 *   "*"                       any public origin (never a private, loopback or link-local address)
 *   "https://app.example.com" exact origin (scheme + host + port); must resolve to public addresses
 *   "https://*.example.com"   the apex and any subdomain on that scheme/port; public addresses only
 * private_origins: exact origins the operator granted; only these may reach non-global addresses.
 *
 * Decisions are made on the addresses a hostname resolves to (all of them, IPv4 and IPv6), not on
 * its name. DNS failure is a denial. Cloud metadata addresses are denied unconditionally. Because a
 * check here and the browser's own connection could see different DNS answers (rebinding), this
 * check is only the early layer: the per-session egress proxy (network/egress-proxy.ts) resolves,
 * validates and connects to the validated address itself, so the address contacted is the
 * address checked.
 */
export interface OriginPolicyConfig {
  allowed_origins: string[];
  /**
   * Exact origins allowed to reach private addresses (operator-granted). When omitted (legacy
   * callers and unit tests), exact private-syntax entries of allowed_origins are treated as granted:
   * callers that build policies from agent input must always pass the computed list.
   */
  private_origins?: string[];
  /** Legacy field. Private-network protection can no longer be disabled; the value is ignored. */
  block_private_network?: boolean;
  /** Subresources (images, scripts, XHR) to non-listed public origins: allowed or denied. Navigations are always checked. */
  subresources: 'allow_public' | 'same_as_navigation';
  /** The user's own machine (localhost, 127.0.0.1, ::1; any port) counts as allowed. For testing apps under development. */
  allow_loopback?: boolean;
}

export interface OriginDecision {
  allowed: boolean;
  reason: string;
  /** Validated addresses, when DNS was consulted (connect to these, not to a fresh lookup). */
  addresses?: string[];
}

const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal']);
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const PASSIVE_SCHEMES = new Set(['data:', 'blob:', 'about:']);

/** Non-global address (private, loopback, link-local, reserved, multicast, mapped forms of these...). */
export function isPrivateAddress(ip: string): boolean {
  return !classifyIp(ip).global;
}

export function hostIsLocalName(host: string): boolean {
  return isLocalName(host);
}

function stripBrackets(h: string): string {
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

function httpScheme(protocol: string): string {
  return protocol === 'ws:' ? 'http:' : protocol === 'wss:' ? 'https:' : protocol;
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
  const scheme = httpScheme(url.protocol);
  if (httpScheme(pattern.protocol) !== scheme) return false;
  const port = url.port || (scheme === 'https:' ? '443' : '80');
  const pport = pattern.port || (httpScheme(pattern.protocol) === 'https:' ? '443' : '80');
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
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || (isIpLiteral(host) && host.startsWith('127.'));
  } catch {
    return false;
  }
}

/** Never looked up: whatever a resolver says, these names stay on this machine. */
function loopbackAddresses(host: string): string[] {
  return isIpLiteral(host) ? [classifyIp(host).normalized] : ['127.0.0.1', '::1'];
}

function isExactPrivateSyntax(entry: string): boolean {
  if (entry === '*' || entry.includes('://*.')) return false;
  try {
    const h = stripBrackets(new URL(entry).hostname.toLowerCase());
    return isIpLiteral(h) ? !classifyIp(h).global : isLocalName(h);
  } catch {
    return false;
  }
}

export class OriginPolicy {
  readonly privateOrigins: string[];

  constructor(
    public readonly config: OriginPolicyConfig,
    readonly resolver: HostResolver = new SystemResolver(),
  ) {
    this.privateOrigins = config.private_origins ?? config.allowed_origins.filter(isExactPrivateSyntax);
  }

  isExplicitlyListed(url: URL): boolean {
    return this.config.allowed_origins.some((e) => matchesOriginEntry(url, e)) || this.isPrivateGranted(url);
  }

  /** The URL's origin was granted (by the operator) permission to reach private addresses. */
  isPrivateGranted(url: URL): boolean {
    return this.privateOrigins.some((e) => matchesOriginEntry(url, e));
  }

  get allowsAnyPublic(): boolean {
    return this.config.allowed_origins.includes('*');
  }

  /**
   * Checks that do not need DNS. Returns undefined when the decision depends on what the hostname
   * resolves to (call check()).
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
    if (METADATA_HOSTS.has(host.replace(/\.$/, ''))) return { allowed: false, reason: 'cloud metadata endpoint is always denied' };
    if (this.config.allow_loopback && isLoopbackUrl(rawUrl)) return { allowed: true, reason: 'app on this machine', addresses: loopbackAddresses(host) };
    const granted = this.isPrivateGranted(url);
    const listed = granted || this.config.allowed_origins.some((e) => matchesOriginEntry(url, e));
    if (!listed && !this.allowsAnyPublic && (kind === 'navigation' || this.config.subresources === 'same_as_navigation')) {
      return { allowed: false, reason: `origin ${url.origin} is not on the allow-list` };
    }
    if (isIpLiteral(host)) {
      const c = classifyIp(host);
      if (c.metadata) return { allowed: false, reason: 'cloud metadata endpoint is always denied' };
      if (c.global) return { allowed: true, reason: listed ? 'origin is on the allow-list (public address)' : 'public IP address', addresses: [c.normalized] };
      if (granted) return { allowed: true, reason: 'operator-granted private origin', addresses: [c.normalized] };
      return { allowed: false, reason: `non-public address ${c.normalized} (${c.embedded ? `${c.range} of ${c.embedded.normalized} ${c.embedded.range}` : c.range}) is not granted by the operator` };
    }
    if (isLocalName(host) && !granted) {
      return { allowed: false, reason: `local name ${host} is not granted by the operator` };
    }
    return undefined; // depends on DNS
  }

  /** Full check: resolves the hostname and validates every address (fail closed). */
  async check(rawUrl: string, kind: 'navigation' | 'subresource'): Promise<OriginDecision> {
    const sync = this.checkSync(rawUrl, kind);
    if (sync) return sync;
    const url = new URL(rawUrl);
    return this.checkResolved(stripBrackets(url.hostname.toLowerCase()), this.isPrivateGranted(url));
  }

  /** Resolve `host` (no cache) and require every address to be global unless `granted`. */
  async checkResolved(host: string, granted: boolean): Promise<OriginDecision> {
    let addrs: string[];
    try {
      addrs = await this.resolver.resolve(host);
    } catch (e) {
      return { allowed: false, reason: `DNS resolution of ${host} failed (fail closed): ${(e as Error).message}` };
    }
    const classes = addrs.map((a) => classifyIp(a));
    const meta = classes.find((c) => c.metadata);
    if (meta) return { allowed: false, reason: `${host} resolves to cloud metadata address ${meta.normalized}` };
    const bad = classes.find((c) => !c.global);
    if (bad && !granted) return { allowed: false, reason: `${host} resolves to non-public address ${bad.normalized} (${bad.range}); only operator-granted origins may reach private addresses` };
    return { allowed: true, reason: granted ? 'operator-granted origin' : 'public origin', addresses: classes.map((c) => c.normalized) };
  }

  /**
   * Decision for a raw TCP destination as seen by the egress proxy (CONNECT host:port, or the
   * host of an absolute-form HTTP request). The proxy cannot tell a navigation from a subresource
   * inside a TLS tunnel, so it enforces the address boundary exactly and the origin boundary at the
   * coarsest level the policy allows (the route layer enforces the finer navigation rules).
   */
  async checkDestination(host: string, port: number, schemes: Array<'http:' | 'https:'>): Promise<OriginDecision> {
    const h = stripBrackets(host.toLowerCase());
    const urls = schemes.map((s) => new URL(`${s}//${isIpLiteral(h) && h.includes(':') ? `[${h}]` : h}:${port}/`));
    if (this.config.allow_loopback && isLoopbackUrl(urls[0].href)) return { allowed: true, reason: 'app on this machine', addresses: loopbackAddresses(h) };
    const granted = urls.some((u) => this.isPrivateGranted(u));
    const listed = granted || urls.some((u) => this.config.allowed_origins.some((e) => matchesOriginEntry(u, e)));
    if (!listed && !this.allowsAnyPublic && this.config.subresources === 'same_as_navigation') {
      return { allowed: false, reason: `${h}:${port} is not on the allow-list` };
    }
    if (METADATA_HOSTS.has(h.replace(/\.$/, ''))) return { allowed: false, reason: 'cloud metadata endpoint is always denied' };
    if (isIpLiteral(h)) {
      const c = classifyIp(h);
      if (c.metadata) return { allowed: false, reason: 'cloud metadata endpoint is always denied' };
      if (!c.global && !granted) return { allowed: false, reason: `non-public address ${c.normalized} (${c.range}) is not granted by the operator` };
      return { allowed: true, reason: c.global ? 'public address' : 'operator-granted private origin', addresses: [c.normalized] };
    }
    if (isLocalName(h) && !granted) return { allowed: false, reason: `local name ${h} is not granted by the operator` };
    return this.checkResolved(h, granted);
  }
}
