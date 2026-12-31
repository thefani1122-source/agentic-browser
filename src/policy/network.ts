import { lookup } from 'node:dns/promises';
import { Resolver as DnsResolver } from 'node:dns/promises';
import { AbrError } from '../contracts/types.js';
import { classifyIp, isIpLiteral, isLocalName } from './ip.js';

/**
 * Network permission model (docs/security-model.md, "Network boundary").
 *
 * Four layers, each set by a different authority:
 *  1. ServerNetworkPolicy  — operator, at startup. The maximum any session can ever reach.
 *       allowed_origins: public origins ("*" = any public origin; never private addresses)
 *       private_origins: exact origins that may resolve to private/loopback/link-local addresses
 *  2. TaskGrant            — operator, at runtime (operator token only), per task_id. May narrow the
 *       public scope and add exact private origins (only if the server allows operator grants).
 *  3. Agent request        — the agent, at session creation. Can only narrow.
 *  4. Effective policy     — computed here: request ∩ (server ∪ grant), per entry, with reasons.
 *
 * The agent cannot disable private-network protection, cannot add origins, and a wildcard never
 * covers a private address. Anything the computation cannot prove is covered is rejected.
 */

export interface ParsedEntry {
  raw: string;
  /** Canonical form: "*", "https://host:port" or "https://*.host:port". */
  canonical: string;
  any: boolean;
  wildcard: boolean;
  scheme?: 'http:' | 'https:';
  host?: string;
  port?: string;
  /** Host is an IP literal that is not global, or a local-only name (localhost, *.internal, single label). */
  privateSyntax: boolean;
}

const ENTRY_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** Parse and validate one origin entry. Throws AbrError(INVALID_ORIGIN) with a precise reason. */
export function parseOriginEntry(raw: string, where: string): ParsedEntry {
  const s = String(raw).trim();
  if (s === '*') return { raw, canonical: '*', any: true, wildcard: false, privateSyntax: false };
  const bad = (why: string): never => {
    throw new AbrError('INVALID_ORIGIN', `${where}: "${raw}" is not a valid origin entry: ${why}`, {
      hint: 'Use "*", "https://host[:port]" or "https://*.example.com". No paths, queries, credentials or partial wildcards.',
      recoverable: false,
    });
  };
  const wildcard = s.includes('://*.');
  if (s.includes('*') && !wildcard) bad('"*" is only allowed alone or as a leading "*." label');
  let u: URL;
  try {
    u = new URL(wildcard ? s.replace('://*.', '://') : s);
  } catch {
    return bad('unparseable URL');
  }
  if (!ENTRY_SCHEMES.has(u.protocol)) bad(`scheme ${u.protocol} is not allowed`);
  if (u.username || u.password) bad('credentials are not allowed');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) bad('paths, queries and fragments are not allowed');
  const scheme = (u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol) as 'http:' | 'https:';
  const host = u.hostname.toLowerCase();
  const port = u.port || (scheme === 'https:' ? '443' : '80');
  if (wildcard) {
    if (isIpLiteral(host)) bad('wildcards cannot be combined with IP addresses');
    if (host.split('.').filter(Boolean).length < 2) bad('wildcard suffix must have at least two labels (e.g. *.example.com)');
  }
  const ipPrivate = isIpLiteral(host) ? !classifyIp(host).global : false;
  const privateSyntax = ipPrivate || (!isIpLiteral(host) && isLocalName(host));
  if (wildcard && privateSyntax) bad('wildcards are never allowed for private or local names');
  const defaultPort = scheme === 'https:' ? '443' : '80';
  const hostPart = isIpLiteral(host) && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const canonical = `${scheme}//${wildcard ? '*.' : ''}${hostPart}${port === defaultPort ? '' : ':' + port}`;
  return { raw, canonical, any: false, wildcard, scheme, host, port, privateSyntax };
}

/** Canonical origin key of a URL (ws/wss mapped to http/https, default port omitted, like URL.origin). */
export function canonicalOrigin(url: string | URL): string | undefined {
  try {
    const u = typeof url === 'string' ? new URL(url) : url;
    const scheme = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    if (scheme !== 'http:' && scheme !== 'https:') return undefined;
    return `${scheme}//${u.host.toLowerCase()}`;
  } catch {
    return undefined;
  }
}

/** Whether entry `a` is covered by (a subset of) entry `b`, for public-scope reasoning. */
function covers(b: ParsedEntry, a: ParsedEntry): boolean {
  if (b.any) return !a.privateSyntax; // "*" covers every public entry, never a private one
  if (a.any) return false;
  if (a.scheme !== b.scheme || a.port !== b.port) return false;
  if (!b.wildcard) return !a.wildcard && a.host === b.host;
  // b = *.suffix covers suffix, x.suffix and *.x.suffix
  return a.host === b.host || a.host!.endsWith('.' + b.host);
}

export interface ServerNetworkPolicy {
  /** Public maximum. "*" = any public origin. Private addresses are never covered by this list. */
  allowed_origins: string[];
  /** Exact origins that may reach private/loopback addresses. No wildcards. */
  private_origins: string[];
  /** Origins used when an agent does not ask for any. Must be inside the maximum. */
  default_origins: string[];
  /** Whether an operator may add per-task grants at runtime (including private origins). */
  allow_operator_grants: boolean;
}

export interface TaskGrant {
  task_id: string;
  /** If set, narrows the public scope for this task (must be inside the server maximum). */
  allowed_origins?: string[];
  /** Exact origins this task may use to reach private addresses (added to the server's). */
  private_origins?: string[];
  /** Origins whose data is disposable for this task (enables side_effect_policy "test-data-only"). */
  test_origins?: string[];
  granted_by: string;
  granted_at: string;
  expires_at?: string;
  note?: string;
}

export interface EffectiveNetworkPolicy {
  allowed_origins: string[];
  private_origins: string[];
  layers: {
    server: { allowed_origins: string[]; private_origins: string[] };
    task_grant?: { allowed_origins?: string[]; private_origins: string[]; granted_by: string };
    requested?: string[];
    effective: string[];
  };
}

/** Validate the operator's server configuration at startup. Throws on anything unsafe. */
export function validateServerNetwork(p: ServerNetworkPolicy, testOrigins: string[]): void {
  const pub = p.allowed_origins.map((e) => parseOriginEntry(e, 'server allowed_origins'));
  for (const e of pub) {
    if (e.privateSyntax) {
      throw new AbrError('INVALID_ORIGIN', `server allowed_origins: "${e.raw}" is a private/local origin; list it under private_origins (--private-origin) instead`, { recoverable: false });
    }
  }
  for (const raw of p.private_origins) {
    const e = parseOriginEntry(raw, 'server private_origins');
    if (e.any || e.wildcard) throw new AbrError('INVALID_ORIGIN', `server private_origins: "${raw}" must be an exact origin`, { recoverable: false });
    if (isIpLiteral(e.host!) && classifyIp(e.host!).metadata) throw new AbrError('INVALID_ORIGIN', `server private_origins: "${raw}" is a cloud metadata endpoint and can never be granted`, { recoverable: false });
  }
  const bound = [...pub, ...p.private_origins.map((e) => parseOriginEntry(e, 'server private_origins'))];
  for (const raw of p.default_origins) {
    const d = parseOriginEntry(raw, 'server default_origins');
    if (!bound.some((b) => (d.privateSyntax || b.privateSyntax ? !d.any && !d.wildcard && b.canonical === d.canonical : covers(b, d)))) {
      throw new AbrError('INVALID_ORIGIN', `server default_origins: "${raw}" is outside the server maximum`, { recoverable: false });
    }
  }
  for (const raw of testOrigins) {
    const t = parseOriginEntry(raw, 'server test_origins');
    if (t.any || t.wildcard) throw new AbrError('INVALID_ORIGIN', `test_origins: "${raw}" must be an exact origin`, { recoverable: false });
  }
}

/** Validate a runtime task grant against the server policy. Throws on anything the server does not allow. */
export function validateGrant(server: ServerNetworkPolicy, g: Omit<TaskGrant, 'granted_at'>): void {
  if (!server.allow_operator_grants) throw new AbrError('BLOCKED_BY_POLICY', 'This server does not accept runtime task grants (start it with operator grants enabled)', { recoverable: false });
  const max = server.allowed_origins.map((e) => parseOriginEntry(e, 'server allowed_origins'));
  for (const raw of g.allowed_origins ?? []) {
    const e = parseOriginEntry(raw, 'grant allowed_origins');
    if (e.privateSyntax) throw new AbrError('INVALID_ORIGIN', `grant allowed_origins: "${raw}" is private; use private_origins`, { recoverable: false });
    if (!max.some((m) => covers(m, e))) throw new AbrError('POLICY_ESCALATION_DENIED', `grant allowed_origins: "${raw}" is outside the server maximum`, { recoverable: false });
  }
  for (const raw of g.private_origins ?? []) {
    const e = parseOriginEntry(raw, 'grant private_origins');
    if (e.any || e.wildcard) throw new AbrError('INVALID_ORIGIN', `grant private_origins: "${raw}" must be an exact origin`, { recoverable: false });
    if (isIpLiteral(e.host!) && classifyIp(e.host!).metadata) throw new AbrError('POLICY_ESCALATION_DENIED', `grant private_origins: "${raw}" is a cloud metadata endpoint and can never be granted`, { recoverable: false });
  }
  for (const raw of g.test_origins ?? []) {
    const e = parseOriginEntry(raw, 'grant test_origins');
    if (e.any || e.wildcard) throw new AbrError('INVALID_ORIGIN', `grant test_origins: "${raw}" must be an exact origin`, { recoverable: false });
  }
}

/**
 * Compute the effective policy. `requested` undefined = use the defaults (server default_origins,
 * narrowed by the grant, plus every private origin the task is entitled to).
 * Throws POLICY_ESCALATION_DENIED listing every requested entry that is not covered.
 */
export function computeEffective(server: ServerNetworkPolicy, grant: TaskGrant | undefined, requested: string[] | undefined): EffectiveNetworkPolicy {
  const serverPub = server.allowed_origins.map((e) => parseOriginEntry(e, 'server allowed_origins'));
  const grantPub = grant?.allowed_origins?.map((e) => parseOriginEntry(e, 'grant allowed_origins'));
  // Public bound: server max, narrowed by the grant if it has a public list.
  const pubBound = grantPub ? grantPub.filter((g) => serverPub.some((s) => covers(s, g))) : serverPub;
  const privBound = new Map<string, string>();
  for (const raw of [...server.private_origins, ...(grant?.private_origins ?? [])]) {
    const e = parseOriginEntry(raw, 'private_origins');
    privBound.set(e.canonical, raw);
  }

  const wanted = requested && requested.length ? requested : [...server.default_origins.filter((d) => {
    const e = parseOriginEntry(d, 'server default_origins');
    return e.privateSyntax ? privBound.has(e.canonical) : pubBound.some((b) => covers(b, e));
  }), ...privBound.values()];
  const allowed: string[] = [];
  const priv: string[] = [];
  const rejected: Array<{ entry: string; reason: string }> = [];
  for (const raw of wanted) {
    let e: ParsedEntry;
    try {
      e = parseOriginEntry(raw, 'allowed_origins');
    } catch (err) {
      rejected.push({ entry: raw, reason: (err as Error).message });
      continue;
    }
    if (!e.any && !e.wildcard && privBound.has(e.canonical)) {
      // Operator-granted origin: may reach private addresses (still never metadata).
      priv.push(e.canonical);
      allowed.push(e.canonical);
      continue;
    }
    if (e.privateSyntax) {
      rejected.push({ entry: raw, reason: 'private/loopback/local origin is not granted by the operator (server private_origins or a task grant)' });
      continue;
    }
    if (pubBound.some((b) => covers(b, e))) allowed.push(e.canonical);
    else rejected.push({ entry: raw, reason: grantPub ? 'outside the operator task grant' : 'outside the server maximum (allowed_origins)' });
  }
  if (rejected.length) {
    throw new AbrError('POLICY_ESCALATION_DENIED', `Requested origins exceed what the operator allows: ${rejected.map((r) => `"${r.entry}" (${r.reason})`).join('; ')}`, {
      hint: 'Request only origins inside the server policy. Private or loopback targets need an operator grant (--private-origin or POST /v1/grants); agents cannot grant themselves network access.',
      recoverable: false,
      details: { rejected },
    });
  }
  const dedupe = (xs: string[]) => [...new Set(xs)];
  return {
    allowed_origins: dedupe(allowed),
    private_origins: dedupe(priv),
    layers: {
      server: { allowed_origins: server.allowed_origins, private_origins: server.private_origins },
      task_grant: grant ? { allowed_origins: grant.allowed_origins, private_origins: grant.private_origins ?? [], granted_by: grant.granted_by } : undefined,
      requested,
      effective: dedupe(allowed),
    },
  };
}

// ------------------------------------------------------------------ DNS

/** Resolves a hostname to every address it currently has. Implementations must not cache. */
export interface HostResolver {
  readonly name: string;
  resolve(host: string): Promise<string[]>;
}

const DNS_TIMEOUT_MS = 5000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), res(v)),
      (e) => (clearTimeout(t), rej(e)),
    );
  });
}

/** System resolver (getaddrinfo: /etc/hosts + configured DNS), all addresses, both families. */
export class SystemResolver implements HostResolver {
  readonly name = 'system';
  async resolve(host: string): Promise<string[]> {
    const addrs = await withTimeout(lookup(host, { all: true, verbatim: true }), DNS_TIMEOUT_MS, `resolving ${host}`);
    if (!addrs.length) throw new Error(`${host} has no addresses`);
    return addrs.map((a) => a.address);
  }
}

/** Explicit DNS servers (e.g. a hardened resolver, or the adversarial test DNS server). A + AAAA. */
export class ServerResolver implements HostResolver {
  readonly name: string;
  private r: DnsResolver;
  constructor(servers: string[]) {
    this.r = new DnsResolver({ timeout: 2000, tries: 2 });
    this.r.setServers(servers);
    this.name = `dns(${servers.join(',')})`;
  }
  async resolve(host: string): Promise<string[]> {
    const [a, aaaa] = await Promise.allSettled([withTimeout(this.r.resolve4(host), DNS_TIMEOUT_MS, `A ${host}`), withTimeout(this.r.resolve6(host), DNS_TIMEOUT_MS, `AAAA ${host}`)]);
    const out = [...(a.status === 'fulfilled' ? a.value : []), ...(aaaa.status === 'fulfilled' ? aaaa.value : [])];
    if (!out.length) {
      const err = a.status === 'rejected' ? (a.reason as Error).message : 'no A/AAAA records';
      throw new Error(`could not resolve ${host}: ${err}`);
    }
    return out;
  }
}
