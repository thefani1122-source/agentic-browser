import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { OriginPolicy } from '../policy/origin.js';

/**
 * Per-session egress proxy: the network enforcement layer below the browser's own instrumentation
 * (docs/security-model.md, "Network boundary", layer 3).
 *
 * Every browser context is created with this proxy and no bypass list (Playwright adds
 * "<-loopback>", so loopback traffic is proxied too). That covers every request the browser's
 * network stack makes for the context: main frames, same- and cross-origin iframes (OOPIFs),
 * dedicated and shared workers, service workers, popups from their very first request, redirect
 * hops (each hop is a new request through the proxy), fetch/XHR/beacons and WebSockets
 * (tunnelled with CONNECT).
 *
 * For each connection the proxy:
 *  1. authenticates the browser (random per-session credentials; other local processes cannot use it);
 *  2. asks the session's effective OriginPolicy about the destination host:port;
 *  3. resolves the hostname itself, validates EVERY address (fail closed on DNS errors), and
 *  4. connects to one of the validated addresses: never to a fresh lookup. Chromium never resolves
 *     proxied hostnames, so a rebinding answer cannot be swapped in after the check.
 *
 * What it cannot see: inside a CONNECT tunnel it sees host:port, not the method or path. Method-level
 * rules (the write guard) are enforced by the browser-level layer. Non-HTTP egress (WebRTC UDP) is
 * disabled with Chromium flags in the provider, not here.
 */
export interface EgressDecisionEvent {
  kind: 'connect' | 'http' | 'upgrade';
  host: string;
  port: number;
  allowed: boolean;
  reason: string;
  address?: string;
  at: number;
}

export interface EgressProxyOptions {
  /** Called for every decision. Blocks must be recorded; allows may be sampled by the caller. */
  onDecision?: (e: EgressDecisionEvent) => void;
  maxConnections?: number;
  connectTimeoutMs?: number;
  /** Optional fixed port (for an OS firewall rule that only lets the browser reach the proxy). */
  port?: number;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export class EgressProxy {
  private server?: Server;
  private sockets = new Set<Duplex>();
  readonly username = `abr-${randomBytes(6).toString('hex')}`;
  readonly password = randomBytes(24).toString('base64url');
  private expectedAuth: Buffer;
  port = 0;
  stats = { allowed: 0, blocked: 0, auth_failures: 0, errors: 0 };
  readonly recentBlocks: EgressDecisionEvent[] = [];
  /**
   * Allowed destinations that could not be reached (refused, reset, unreachable), by host:port.
   * The proxy fails the browser's connection instead of answering with a synthetic HTTP error, so
   * pages see a network error exactly as they would without the proxy; the session reads the real
   * cause from here to report it.
   */
  private upstreamErrors = new Map<string, { error: string; at: number }>();

  upstreamError(hostPort: string, withinMs = 15_000): string | undefined {
    const e = this.upstreamErrors.get(hostPort.toLowerCase());
    return e && Date.now() - e.at <= withinMs ? e.error : undefined;
  }

  private noteUpstreamError(host: string, port: number, e: unknown): void {
    this.stats.errors++;
    const key = `${host.replace(/^\[|\]$/g, '')}:${port}`.toLowerCase();
    this.upstreamErrors.delete(key);
    this.upstreamErrors.set(key, { error: ((e as NodeJS.ErrnoException).code ?? '') + ' ' + String((e as Error).message ?? e).split('\n')[0], at: Date.now() });
    if (this.upstreamErrors.size > 200) this.upstreamErrors.delete(this.upstreamErrors.keys().next().value!);
  }

  constructor(
    private readonly policy: () => OriginPolicy,
    private readonly opts: EgressProxyOptions = {},
  ) {
    this.expectedAuth = Buffer.from('Basic ' + Buffer.from(`${this.username}:${this.password}`).toString('base64'));
  }

  get serverUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<number> {
    const server = createServer((req, res) => void this.onRequest(req, res));
    server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.onConnect(req, socket, head));
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.onUpgrade(req, socket, head));
    server.on('connection', (s: Socket) => this.track(s));
    server.on('clientError', (_e, socket) => socket.destroy());
    server.maxConnections = this.opts.maxConnections ?? 512;
    this.server = server;
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(this.opts.port ?? 0, '127.0.0.1', () => res());
    });
    this.port = (server.address() as { port: number }).port;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((res) => (this.server ? this.server.close(() => res()) : res()));
    this.server = undefined;
  }

  private track(s: Duplex): void {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    s.on('error', () => undefined);
  }

  private authorized(req: IncomingMessage): boolean {
    const got = Buffer.from(String(req.headers['proxy-authorization'] ?? ''));
    const ok = got.length === this.expectedAuth.length && timingSafeEqual(got, this.expectedAuth);
    if (!ok) this.stats.auth_failures++;
    return ok;
  }

  private record(e: Omit<EgressDecisionEvent, 'at'>): void {
    const ev = { ...e, at: Date.now() };
    if (ev.allowed) this.stats.allowed++;
    else {
      this.stats.blocked++;
      this.recentBlocks.push(ev);
      if (this.recentBlocks.length > 200) this.recentBlocks.shift();
    }
    this.opts.onDecision?.(ev);
  }

  private async dial(addresses: string[], port: number): Promise<Socket> {
    let lastErr: Error | undefined;
    for (const address of addresses) {
      try {
        return await new Promise<Socket>((res, rej) => {
          const s = connect({ host: address, port, family: address.includes(':') ? 6 : 4 });
          const t = setTimeout(() => {
            s.destroy();
            rej(new Error(`connect to ${address}:${port} timed out`));
          }, this.opts.connectTimeoutMs ?? 10_000);
          s.once('connect', () => {
            clearTimeout(t);
            res(s);
          });
          s.once('error', (e) => {
            clearTimeout(t);
            rej(e);
          });
        });
      } catch (e) {
        lastErr = e as Error;
      }
    }
    throw lastErr ?? new Error('no address to connect to');
  }

  private async onConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    this.track(client);
    if (!this.authorized(req)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="abr"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const target = String(req.url ?? '');
    const m = target.match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
    if (!m) {
      this.record({ kind: 'connect', host: target, port: 0, allowed: false, reason: 'malformed CONNECT target' });
      client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const host = m[1];
    const port = Number(m[2]);
    const d = await this.policy().checkDestination(host, port, ['https:', 'http:']);
    if (!d.allowed || !d.addresses?.length) {
      this.record({ kind: 'connect', host, port, allowed: false, reason: d.reason });
      client.end(`HTTP/1.1 403 Forbidden\r\nX-ABR-Blocked: ${encodeURIComponent(d.reason).slice(0, 300)}\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    let upstream: Socket;
    try {
      upstream = await this.dial(d.addresses, port);
    } catch (e) {
      // A failed CONNECT is already a network error in the browser (ERR_TUNNEL_CONNECTION_FAILED).
      this.noteUpstreamError(host, port, e);
      client.end(`HTTP/1.1 502 Bad Gateway\r\nX-ABR-Error: ${encodeURIComponent((e as Error).message).slice(0, 200)}\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    this.track(upstream);
    this.record({ kind: 'connect', host, port, allowed: true, reason: d.reason, address: upstream.remoteAddress });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    const kill = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on('error', kill);
    client.on('error', kill);
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  }

  /** Absolute-form http:// requests (plain HTTP through the proxy). */
  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="abr"', 'content-length': '0' });
      res.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(String(req.url));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== 'http:') {
      this.record({ kind: 'http', host: url.host, port: 0, allowed: false, reason: `scheme ${url.protocol} is not proxied` });
      res.writeHead(403, { 'x-abr-blocked': 'scheme not allowed' }).end();
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    // Chromium marks the fetch of a service worker's main script with "Service-Worker: script".
    // Service workers are not allowed in sessions (they outlive pages and see every request of
    // their scope), so the script never reaches the server. Over HTTPS the header is inside the
    // TLS tunnel; there the browser layer refuses registration instead.
    if (String(req.headers['service-worker'] ?? '').toLowerCase() === 'script') {
      const reason = 'service worker registration is not allowed';
      this.record({ kind: 'http', host, port, allowed: false, reason });
      res.writeHead(403, { 'content-type': 'text/plain', 'x-abr-blocked': encodeURIComponent(reason) });
      res.end(`Blocked by ABR network policy: ${reason}\n`);
      return;
    }
    const d = await this.policy().checkDestination(host, port, ['http:']);
    if (!d.allowed || !d.addresses?.length) {
      this.record({ kind: 'http', host, port, allowed: false, reason: d.reason });
      res.writeHead(403, { 'content-type': 'text/plain', 'x-abr-blocked': encodeURIComponent(d.reason).slice(0, 300) });
      res.end(`Blocked by ABR network policy: ${d.reason}\n`);
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    headers.host = url.host;
    let socket: Socket;
    try {
      socket = await this.dial(d.addresses, port);
    } catch (e) {
      // Not a synthetic 502: that would tell the page (and the agent) the application answered with
      // an HTTP error. Fail the connection so the browser reports a network error, as it would
      // without the proxy; the cause is kept for the session (upstreamError).
      this.noteUpstreamError(host, port, e);
      req.socket.destroy();
      return;
    }
    this.track(socket);
    this.record({ kind: 'http', host, port, allowed: true, reason: d.reason, address: socket.remoteAddress });
    // Use the already-connected socket to the validated address: no second resolution.
    const up = httpRequest({ createConnection: () => socket, method: req.method, path: url.pathname + url.search, headers, setHost: false });
    up.on('response', (r) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
      res.writeHead(r.statusCode ?? 502, r.statusMessage, out);
      r.pipe(res);
    });
    up.on('error', (e) => {
      this.noteUpstreamError(host, port, e);
      if (!res.headersSent) req.socket.destroy();
      else res.destroy();
    });
    req.pipe(up);
  }

  /** Absolute-form ws:// upgrade requests (some clients use these instead of CONNECT). */
  private async onUpgrade(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    this.track(client);
    if (!this.authorized(req)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="abr"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let url: URL;
    try {
      url = new URL(String(req.url));
    } catch {
      client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    const d = url.protocol === 'http:' || url.protocol === 'ws:' ? await this.policy().checkDestination(host, port, ['http:']) : { allowed: false, reason: `scheme ${url.protocol}`, addresses: [] };
    if (!d.allowed || !d.addresses?.length) {
      this.record({ kind: 'upgrade', host, port, allowed: false, reason: d.reason });
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let up: Socket;
    try {
      up = await this.dial(d.addresses, port);
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.track(up);
    this.record({ kind: 'upgrade', host, port, allowed: true, reason: d.reason, address: up.remoteAddress });
    const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      if (/^proxy-/i.test(k)) continue;
      lines.push(`${k}: ${k.toLowerCase() === 'host' ? url.host : req.rawHeaders[i + 1]}`);
    }
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
    up.on('close', () => client.destroy());
    client.on('close', () => up.destroy());
  }
}
