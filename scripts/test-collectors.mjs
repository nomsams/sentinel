import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fetchWithRetry, RetryableError } from "./lib/collector.mjs";
import { collectTrades, normalizeTrade } from "./fetch-capitol-trades.mjs";
import { extractMembers } from "./fetch-committee-memberships.mjs";
import { fetchTreasury } from "./fetch-rates.mjs";
import { SOURCES, updateSource } from "./update-data.mjs";

const dataDirectory = resolve(fileURLToPath(new URL("../data", import.meta.url)));
const fast = { baseDelayMs: 5, timeoutMs: 300 };
let server;
let base;
let handler;
let requests;

before(async () => {
  server = createServer((request, response) => { requests += 1; handler(request, response, requests); });
  await new Promise(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise));
  base = `http://127.0.0.1:${server.address().port}/`;
});
after(() => { server.closeAllConnections(); server.close(); });

function serve(nextHandler) {
  requests = 0;
  handler = nextHandler;
}

test("retries server errors, dropped connections, and timeouts", async () => {
  serve((request, response, count) => {
    if (count === 1) { response.writeHead(503); return response.end("busy"); }
    if (count === 2) return request.socket.destroy();
    if (count === 3) return undefined;
    return response.end("ok");
  });
  assert.equal(await fetchWithRetry(base, fast), "ok");
  assert.equal(requests, 4);
});

test("honours Retry-After", async () => {
  serve((request, response, count) => {
    if (count === 1) { response.writeHead(429, { "Retry-After": "1" }); return response.end(); }
    return response.end("ok");
  });
  const started = Date.now();
  await fetchWithRetry(base, fast);
  assert(Date.now() - started >= 950);
});

test("does not hammer a source that refuses access", async () => {
  serve((request, response) => { response.writeHead(403); response.end("Forbidden"); });
  await assert.rejects(fetchWithRetry(base, fast), /HTTP 403: Forbidden/);
  assert.equal(requests, 1);
});

test("retries unusable 200 responses, then gives up", async () => {
  serve((request, response) => response.end("{}"));
  await assert.rejects(fetchWithRetry(base, { ...fast, attempts: 3, parse: () => { throw new RetryableError("maxlag"); } }), /maxlag/);
  assert.equal(requests, 3);
});

const rawTrade = (overrides = {}) => ({
  id: "t1", member_slug: "jane-doe", member_name: "Jane Doe", ticker: "abc", asset_description: "ABC Corp",
  transaction_type: "purchase", transaction_date: "2026-12-01", disclosure_date: "2026-12-11",
  amount_min: 1001, amount_max: 15000, owner: "spouse", source_url: "https://example.com/filing.pdf", ...overrides
});
const member = { slug: "jane-doe", bioguide_id: "D000001", name: "Jane Doe Jr.", party: "D", state: "CA", chamber: "house" };

test("normalizes a congressional trade", () => {
  const trade = normalizeTrade(rawTrade(), member, 2);
  assert.equal(trade.politicianId, "D000001");
  assert.equal(trade.lastName, "Doe");
  assert.equal(trade.party, "democrat");
  assert.equal(trade.type, "buy");
  assert.equal(trade.issuerTicker, "ABC");
  assert.equal(trade.reportingGap, 10);
  assert.equal(trade.sizeDisplay, "1K–15K");
  assert.equal(trade.tradedDisplay, "1 Dec 2026");
  assert.equal(normalizeTrade(rawTrade({ transaction_type: "exchange" }), member, 1), null);
  assert.equal(normalizeTrade(rawTrade({ transaction_date: null }), member, 1), null);
});

test("collects trades up to the 90-day boundary and drops duplicates", async t => {
  const now = Date.parse("2026-12-30T00:00:00Z");
  const pages = [
    Array.from({ length: 100 }, (_, index) => rawTrade({ id: `a${index}` })),
    [rawTrade({ id: "a99" }), ...Array.from({ length: 50 }, (_, index) => rawTrade({ id: `b${index}`, transaction_type: "sale" })), rawTrade({ id: "old", transaction_date: "2026-09-01" })]
  ];
  const requested = [];
  t.mock.method(globalThis, "fetch", async url => {
    requested.push(String(url));
    const { pathname, searchParams } = new URL(url);
    const page = Number(searchParams.get("page"));
    const isTrades = pathname.endsWith("/trades");
    return Response.json({ data: isTrades ? pages[page - 1] : [member], meta: { has_more: isTrades } });
  });
  const payload = await collectTrades({ now, requestDelayMs: 0 });
  assert.equal(payload.source.pagesFetched, 2);
  assert.equal(payload.trades.length, 150);
  assert(!payload.trades.some(trade => trade.id === "old"));
  assert(requested.every(url => !url.includes("sort=")), "The API rejects sort=date");
});

test("keeps the previous roster while a new Congress page is still empty", () => {
  const committee = { name: "Budget", title: "United States House Committee on the Budget", chamber: "house" };
  const wikitext = "==Members, 120th Congress==\nTo be announced.\n==Members, 119th Congress==\n* [[Jane Doe]], California, Chair\n==History==\n";
  const roster = extractMembers(wikitext, committee);
  assert.equal(roster.congress, 119);
  assert.deepEqual(roster.assignments.map(item => [item.name, item.state]), [["Jane Doe", "CA"]]);
  const filled = extractMembers(wikitext.replace("To be announced.", "* [[John Roe]], Texas"), committee);
  assert.equal(filled.congress, 120);
  assert.equal(filled.assignments[0].name, "John Roe");
});

test("combines two years of Treasury data in early January", async () => {
  const feed = (year, count) => `<feed xmlns="x">${Array.from({ length: count }, (_, index) => `<entry>${year}-${index}</entry>`).join("")}</feed>`;
  const load = async url => url.endsWith("2027") ? feed(2027, 1) : feed(2026, 250);
  const { body } = await fetchTreasury(new Date("2027-01-04T12:00:00Z"), load);
  assert.equal(body.match(/<entry>/g).length, 45);
  assert(body.endsWith("<entry>2026-249</entry><entry>2027-0</entry></feed>"));
});

test("a failed source keeps its snapshot and only becomes stale past its limit", async t => {
  const directory = await mkdtemp(join(tmpdir(), "sentinel-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = SOURCES.openinsider;
  const path = join(directory, source.file);
  await copyFile(join(dataDirectory, source.file), path);
  const original = await readFile(path, "utf8");
  const fetchedAt = Date.parse(JSON.parse(original).source.fetchedAt);
  const options = { dataDirectory: directory, now: fetchedAt + 3600000 };

  const crashed = await updateSource(source, { ...options, run: async () => { throw new Error("boom"); } });
  assert.deepEqual([crashed.ok, crashed.stale, crashed.detail], [false, false, "boom"]);

  const corrupted = await updateSource(source, { ...options, run: () => writeFile(path, '{"source":{},"sections":[]}') });
  assert.deepEqual([corrupted.ok, corrupted.stale], [false, false]);
  assert.equal(await readFile(path, "utf8"), original);

  const old = await updateSource(source, { ...options, now: fetchedAt + (source.maxAgeHours + 1) * 3600000, run: async () => { throw new Error("boom"); } });
  assert.equal(old.stale, true);

  const good = await updateSource(source, { ...options, run: async () => {} });
  assert.equal(good.ok, true);
});
