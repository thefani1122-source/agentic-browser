import ipaddr from 'ipaddr.js';
import { isIP } from 'node:net';

/**
 * IP address classification for the network policy (docs/security-model.md, "Network boundary").
 *
 * Classification uses ipaddr.js, which tracks the IANA IPv4/IPv6 special-purpose address
 * registries, plus two conservative rules on top:
 *  - IPv6 is only "global" inside 2000::/3 (the only block IANA allocates for global unicast);
 *  - addresses that embed an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64 64:ff9b::/96,
 *    6to4 2002::/16, Teredo 2001::/32) are classified by the embedded IPv4 address, and are never
 *    more permissive than it.
 * Anything that is not a well-formed address is NOT global (fail closed).
 */
export interface IpClass {
  address: string;
  /** Normalised textual form (IPv4 dotted quad, IPv6 RFC 5952). */
  normalized: string;
  family: 4 | 6;
  /** ipaddr.js range name, e.g. "unicast", "loopback", "private", "linkLocal", "uniqueLocal", "ipv4Mapped". */
  range: string;
  /** True only for globally routable unicast addresses. */
  global: boolean;
  /** For IPv6 forms that carry an IPv4 address, its classification. */
  embedded?: IpClass;
  /** Cloud metadata services are denied unconditionally, even with an operator private-network grant. */
  metadata: boolean;
}

const METADATA = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254', '192.0.0.192']);

function embeddedV4(v6: ipaddr.IPv6): ipaddr.IPv4 | undefined {
  const range = v6.range();
  const b = v6.toByteArray();
  const v4 = (o: number) => new ipaddr.IPv4([b[o], b[o + 1], b[o + 2], b[o + 3]]);
  if (range === 'ipv4Mapped') return v6.toIPv4Address();
  if (range === 'rfc6052' || range === 'rfc6145') return v4(12); // NAT64 / SIIT: last 32 bits
  if (range === '6to4') return v4(2); // 2002:AABB:CCDD::/48
  if (range === 'teredo') return new ipaddr.IPv4(b.slice(12, 16).map((x) => x ^ 0xff)); // client address, obfuscated
  // IPv4-compatible ::a.b.c.d (deprecated): top 96 bits zero.
  if (b.slice(0, 12).every((x) => x === 0) && !(b[12] === 0 && b[13] === 0 && b[14] === 0 && b[15] <= 1)) return v4(12);
  return undefined;
}

export function classifyIp(address: string): IpClass {
  const raw = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  // Strip an IPv6 zone id ("fe80::1%eth0"): the zone never makes an address global.
  const noZone = raw.includes('%') ? raw.slice(0, raw.indexOf('%')) : raw;
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    // isValid accepts non-standard IPv4 forms (octal, hex, short); parse normalises them, which is
    // what getaddrinfo and the URL parser do too, so the decision is about the address actually used.
    parsed = ipaddr.parse(noZone);
  } catch {
    return { address, normalized: address, family: isIP(noZone) === 6 ? 6 : 4, range: 'invalid', global: false, metadata: false };
  }
  const normalized = parsed.toString();
  const metadata = METADATA.has(normalized);
  if (parsed.kind() === 'ipv4') {
    const range = parsed.range();
    return { address, normalized, family: 4, range, global: range === 'unicast' && !metadata, metadata };
  }
  const v6 = parsed as ipaddr.IPv6;
  const range = v6.range();
  const v4 = embeddedV4(v6);
  if (v4) {
    const embedded = classifyIp(v4.toString());
    return { address, normalized, family: 6, range, global: embedded.global && range !== 'ipv4Mapped', embedded, metadata: metadata || embedded.metadata };
  }
  const inGlobalBlock = v6.match(ipaddr.IPv6.parse('2000::'), 3);
  return { address, normalized, family: 6, range, global: range === 'unicast' && inGlobalBlock && !metadata, metadata };
}

/** True if the string is an IP literal (any accepted form), bracketed or not. */
export function isIpLiteral(host: string): boolean {
  const h = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return isIP(h.includes('%') ? h.slice(0, h.indexOf('%')) : h) !== 0;
}

/** Hostnames that resolve to the local machine or a local network by convention. */
export function isLocalName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa') || !h.includes('.');
}
