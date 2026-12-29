// veris must never fetch a private address for a caller. "No fetch" is proven by
// a local server that records every request, not only by the error message.

import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env.VERIS_ALLOW_PRIVATE;
const dir = mkdtempSync(join(tmpdir(), "veris-ssrf-"));
process.env.VERIS_LEDGER_FILE = join(dir, "ledger.jsonl");
process.env.VERIS_WATCH_FILE = join(dir, "watches.json");
const { FileCacheStore } = await import("../dist/cache.js");
const { createGate } = await import("../dist/gate.js");
const { addWatch, listWatches } = await import("../dist/watch.js");
const { resolveRsl } = await import("../dist/policy.js");
const { readUrl } = await import("../dist/read.js");
const { createSafeFetch, isBlockedAddress, assertPublicUrl, MAX_REDIRECTS } = await import(
  "../dist/safe-fetch.js"
);

let hits: string[] = [];
const server = createServer((req, res) => {
  hits.push(`${req.headers.host} ${req.url}`);
  const to = new URL(req.url!, "http://x").searchParams.get("to");
  if (req.url === "/loop") return res.writeHead(302, { location: "/loop" }).end();
  if (to) return res.writeHead(302, { location: to }).end();
  if (req.url === "/license.xml") {
    return res.writeHead(200, { "content-type": "application/rsl+xml" }).end(
      `<rsl xmlns="https://rslstandard.org/rsl"><content url="/"><license>
        <payment type="free"/></license></content></rsl>`,
    );
  }
  res.writeHead(200, { "content-type": "text/plain" }).end("hello");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address() as { port: number };
after(() => server.close());
beforeEach(() => {
  hits = [];
  delete process.env.VERIS_ALLOW_PRIVATE;
});

const cache = new FileCacheStore(join(dir, "cache"));
const gate = createGate(cache, 60_000);
const init = () => ({ headers: {}, signal: AbortSignal.timeout(5000) });

// Fake DNS. Every name answers with the given addresses.
const dnsTo = (...ips: string[]) => {
  const calls: string[] = [];
  const lookup = ((host: string, _o: unknown, cb: Function) => {
    calls.push(host);
    cb(null, ips.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  }) as any;
  return { lookup, calls };
};
// Treats only the test server's 127.0.0.1 as public, so "public site" cases run
// offline. Everything else keeps the real rules.
const asPublic = (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip);

test("private, loopback, link-local and metadata addresses are blocked", () => {
  for (const ip of [
    "0.0.0.0", "10.0.0.1", "100.100.100.200", "127.0.0.1", "127.255.255.254",
    "168.63.129.16", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd00:ec2::254", "fe80::1", "fe80::1%en0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1",
    "64:ff9b::7f00:1", "64:ff9b::169.254.169.254", "2002:7f00:1::", "not-an-ip",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
});

test("public addresses are not blocked, including range neighbours", () => {
  for (const ip of [
    "1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0",
    "169.253.255.255", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0",
    "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808",
  ]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("gate refuses private URLs in every spelling and sends nothing", async () => {
  for (const host of [
    "localhost", "LOCALHOST", "localhost.", "app.localhost", "127.0.0.1", "127.1",
    "2130706433", "0x7f000001", "0177.0.0.1", "0.0.0.0", "[::1]", "[::ffff:127.0.0.1]",
    "169.254.169.254", "192.168.1.1", "10.0.0.1",
  ]) {
    await assert.rejects(gate(`http://${host}:${port}/`, "test"), /^BlockedTargetError: Blocked/, host);
  }
  assert.deepEqual(hits, []);
});

test("only http and https are accepted", () => {
  for (const u of ["file:///etc/passwd", "data:text/plain,hi", "ftp://example.com/"]) {
    assert.throws(() => assertPublicUrl(u), /instead of http or https/);
  }
});

test("readUrl is guarded on its own, without the gate", async () => {
  await assert.rejects(readUrl(`http://127.0.0.1:${port}/`), { name: "BlockedTargetError" });
  assert.deepEqual(hits, []);
});

test("watch_manage refuses a private URL and stores no watch", async () => {
  await assert.rejects(addWatch(`http://127.0.0.1:${port}/`, undefined, cache), {
    name: "BlockedTargetError",
  });
  assert.deepEqual(await listWatches(), []);
  assert.deepEqual(hits, []);
});

test("a page's license link to a private address is not fetched", async () => {
  const link = `http://127.0.0.1:${port}/license.xml`;
  assert.equal(await resolveRsl("http://site.example/a", [link]), null);
  assert.deepEqual(hits, []);
});

test("a public name that resolves to a private address is blocked", async () => {
  for (const ips of [["127.0.0.1"], ["8.8.8.8", "127.0.0.1"], ["::1"]]) {
    const f = createSafeFetch({ lookup: dnsTo(...ips).lookup });
    await assert.rejects(f(`http://evil.example:${port}/`, init()), {
      name: "BlockedTargetError",
      message: /evil\.example resolves to a private/,
    });
  }
  assert.deepEqual(hits, []);
});

test("DNS is asked once, so the checked address is the one connected to", async () => {
  const d = dnsTo("127.0.0.1");
  const f = createSafeFetch({ lookup: d.lookup, isBlocked: asPublic });
  const res = await f(`http://public.example:${port}/`, init());
  assert.equal(await res.text(), "hello");
  assert.deepEqual(d.calls, ["public.example"]);
  assert.deepEqual(hits, [`public.example:${port} /`]);
});

test("a public redirect to a private address is blocked before the second request", async () => {
  const f = createSafeFetch({ lookup: dnsTo("127.0.0.1").lookup, isBlocked: asPublic });
  for (const to of [
    `http://localhost:${port}/secret`,
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1/",
    "file:///etc/passwd",
  ]) {
    hits = [];
    const start = `http://public.example:${port}/?to=${encodeURIComponent(to)}`;
    await assert.rejects(f(start, init()), { name: "BlockedTargetError" }, to);
    assert.equal(hits.length, 1, to);
  }
});

test("public redirects still work, and res.url is the final URL", async () => {
  const f = createSafeFetch({ lookup: dnsTo("127.0.0.1").lookup, isBlocked: asPublic });
  const res = await f(`http://public.example:${port}/?to=/final`, init());
  assert.equal(res.status, 200);
  assert.equal(res.url, `http://public.example:${port}/final`);
  assert.equal(await res.text(), "hello");
});

test("redirect loops stop at the cap", async () => {
  const f = createSafeFetch({ lookup: dnsTo("127.0.0.1").lookup, isBlocked: asPublic });
  await assert.rejects(f(`http://public.example:${port}/loop`, init()), /Too many redirects/);
  assert.equal(hits.length, MAX_REDIRECTS + 1);
});

test("VERIS_ALLOW_PRIVATE=1 opts in, but only for http(s)", async () => {
  process.env.VERIS_ALLOW_PRIVATE = "1";
  const r = await readUrl(`http://localhost:${port}/`);
  assert.equal(r.content, "hello");
  assert.throws(() => assertPublicUrl("file:///etc/passwd"), /instead of http or https/);
});
