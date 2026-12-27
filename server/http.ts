import type { IncomingMessage as Http1Request, OutgoingHttpHeaders } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';

export type IncomingMessage = Http1Request | Http2ServerRequest;
/** Public response operations shared by HTTP/1 and HTTP/2; no socket-level methods. */
export interface ServerResponse extends NodeJS.WritableStream {
  statusCode: number;
  readonly headersSent: boolean;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly writableFinished: boolean;
  destroy(error?: Error): void;
  getHeader(name: string): number | string | string[] | undefined;
  setHeader(name: string, value: number | string | readonly string[]): void;
  writeHead(statusCode: number, headers?: OutgoingHttpHeaders): void;
}

/** Resolve the target independently of Origin or forwarded headers. Conflicting targets are invalid. */
export function requestAuthority(req: IncomingMessage): string | undefined {
  const parse = (value: unknown) => {
    if (typeof value !== 'string' || !value || /[\s,/@?#\\]/.test(value)) return undefined;
    try {
      const scheme = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
      const url = new URL(`${scheme}://${value}`);
      return url.hostname ? url.host : undefined;
    } catch { return undefined; }
  };
  const host = req.headers.host, authority = req.headers[':authority'];
  const target = parse(authority ?? host);
  if (authority !== undefined && host !== undefined && parse(host) !== target) return undefined;
  return target;
}

export function sameOriginAction(req: IncomingMessage, action: string) {
  if (req.headers['x-voidplayer-action'] !== action) return false;
  const origin = URL.parse(req.headers.origin ?? '');
  return !!origin && origin.host === requestAuthority(req) && origin.protocol === ((req.socket as { encrypted?: boolean }).encrypted ? 'https:' : 'http:')
    && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash;
}

/** Compare normalized hostnames, never DNS results, Origin or forwarding headers.
 * A wildcard listener permits literal LAN addresses, not arbitrary DNS names. */
export function requestHostPolicy(bind = '127.0.0.1', hosts: readonly string[] = [], certificate?: string) {
  const wildcard = bind === '0.0.0.0' || bind === '::';
  const allowed = new Set(['localhost', '127.0.0.1', '[::1]']);
  for (const host of [bind, ...hosts]) {
    const name = isIP(host) === 6 ? `[${host}]` : host;
    allowed.add(new URL('http://' + name).hostname);
  }
  const cert = certificate ? new X509Certificate(certificate) : undefined;
  return (hostname: string) => {
    if (allowed.has(hostname)) return true;
    const name = hostname.replace(/^\[|\]$/g, '');
    if (isIP(name)) return wildcard || !!cert?.checkIP(name);
    return !!cert?.checkHost(name, { subject: 'never', wildcards: false });
  };
}
