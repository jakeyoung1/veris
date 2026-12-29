// Outbound guard for every URL a caller, a page, or a robots.txt can influence.
// Without it, a prompt-injected agent could make veris read localhost, the LAN,
// or a cloud metadata endpoint and hand the response back (SSRF).
//
// Two checks per hop:
//   1. assertPublicUrl(): scheme and literal host, before any DNS or socket.
//   2. guardedLookup: every address DNS returned, inside the socket's own
//      lookup. The address checked is the address connected to, so there is no
//      gap between check and connect for DNS rebinding to use.
// Redirects are followed by hand so each hop gets both checks.
//
// Not covered: a public server that proxies to private hosts on its own side,
// and networks that route a public address to something internal.

import dns from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch, type Response } from "undici";

export const MAX_REDIRECTS = 10;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export class BlockedTargetError extends Error {
  constructor(target: string, why: string) {
    super(
      `Blocked: ${target} ${why}. veris only reads public http(s) addresses. ` +
        "For local development, set VERIS_ALLOW_PRIVATE=1.",
    );
    this.name = "BlockedTargetError";
  }
}

// IANA special-purpose ranges that are not ordinary public hosts.
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this host"; 0.0.0.0 reaches localhost on Linux and macOS
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier NAT, Tailscale, Alibaba metadata
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure platform endpoint, a public address in name only
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];
const V6_BLOCKED: [string, number][] = [
  ["::", 96], // unspecified, loopback, deprecated IPv4-compatible
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001::", 32], // Teredo, embeds an IPv4 address
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
];

const v4 = new BlockList();
for (const [net, bits] of V4_BLOCKED) v4.addSubnet(net, bits, "ipv4");
const v6 = new BlockList();
for (const [net, bits] of V6_BLOCKED) v6.addSubnet(net, bits, "ipv6");

// IPv4-mapped (::ffff:a.b.c.d) and well-known NAT64 (64:ff9b::a.b.c.d) carry a
// real IPv4 destination in the last 32 bits. NAT64 can't be blocked outright:
// on IPv6-only networks it is how public IPv4 sites resolve.
function embeddedV4(ip: string): string | null {
  // The URL parser gives one canonical compressed hex form.
  const canon = new URL(`http://[${ip.split("%")[0]}]/`).hostname.slice(1, -1);
  const m = /^(?:::ffff:|64:ff9b::)(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/.exec(canon);
  if (!m) return canon === "64:ff9b::" ? "0.0.0.0" : null;
  const hi = parseInt(m[1] ?? "0", 16);
  const lo = parseInt(m[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return v4.check(ip, "ipv4");
  if (family !== 6) return true; // not an address: never connect to it
  const inner = embeddedV4(ip);
  if (inner) return v4.check(inner, "ipv4");
  return v6.check(ip.split("%")[0], "ipv6");
}

const allowPrivate = (): boolean => process.env.VERIS_ALLOW_PRIVATE === "1";

export interface GuardOptions {
  // Test seams. Production code uses the defaults.
  lookup?: typeof dns.lookup;
  isBlocked?: (ip: string) => boolean;
}

// Scheme and literal-host check. No network. The URL parser has already turned
// forms like 2130706433, 0x7f.1 and 127.1 into dotted quads.
export function assertPublicUrl(url: string, isBlocked = isBlockedAddress): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new BlockedTargetError(url, "is not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new BlockedTargetError(url, `uses ${u.protocol} instead of http or https`);
  }
  if (allowPrivate()) return u;
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new BlockedTargetError(url, "points to this machine");
  }
  if (isIP(host) && isBlocked(host)) {
    throw new BlockedTargetError(url, "is a private or reserved address");
  }
  return u;
}

export function createSafeFetch(opts: GuardOptions = {}) {
  const lookup = opts.lookup ?? dns.lookup;
  const isBlocked = opts.isBlocked ?? isBlockedAddress;

  // Runs inside net.connect / tls.connect. One non-public answer fails the
  // whole lookup, so a mixed answer can't be retried into the private one.
  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      if (!allowPrivate() && addresses.some((a) => isBlocked(a.address))) {
        return callback(
          new BlockedTargetError(hostname, "resolves to a private or reserved address"),
          "",
          0,
        );
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
  const dispatcher = new Agent({ connect: { lookup: guardedLookup } });

  return async function safeFetch(
    url: string,
    init: { headers: Record<string, string>; signal: AbortSignal },
  ): Promise<Response> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const from = assertPublicUrl(current, isBlocked);
      let res: Response;
      try {
        res = await undiciFetch(current, { ...init, redirect: "manual", dispatcher });
      } catch (e) {
        // fetch wraps socket errors as "fetch failed"; surface the real reason.
        if (e instanceof Error && e.cause instanceof BlockedTargetError) throw e.cause;
        throw e;
      }
      const location = REDIRECT_STATUS.has(res.status) ? res.headers.get("location") : null;
      if (location === null) return res;
      await res.body?.cancel();
      current = new URL(location, from).toString();
    }
    throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) for ${url}`);
  };
}

export const safeFetch = createSafeFetch();
