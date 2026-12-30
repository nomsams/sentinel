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
import "../crypto-collectors.js";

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

function cryptoResponses() {
  const day = 86400;
  const start = 1767225600;
  const coin = (index, overrides = {}) => ({
    id: `coin-${index}`, symbol: `c${index}`, name: `Coin ${index}`, current_price: 10 + index, market_cap: 1e9 - index, total_volume: 1e6, market_cap_rank: index,
    price_change_percentage_1h_in_currency: 0.1, price_change_percentage_24h_in_currency: index % 2 ? 2 : -2, price_change_percentage_7d_in_currency: 5,
    sparkline_in_7d: { price: Array.from({ length: 168 }, (_, point) => point) }, ...overrides
  });
  const stablecoin = coin(20, { current_price: 1, price_change_percentage_24h_in_currency: 0.01, price_change_percentage_7d_in_currency: 0 });
  return {
    "api.coingecko.com/api/v3/coins": [...Array.from({ length: 19 }, (_, index) => coin(index + 1)), stablecoin],
    "api.coinpaprika.com/v1/tickers": Array.from({ length: 20 }, (_, index) => ({
      id: `p-${index}`, symbol: `P${index}`, name: `Paprika ${index}`, rank: index + 1,
      quotes: { USD: { price: 5, market_cap: 1e9, volume_24h: 1, percent_change_1h: 0, percent_change_24h: 3, percent_change_7d: 3 } }
    })),
    "api.coinpaprika.com/v1/global": { market_cap_usd: 2e12, volume_24h_usd: 1e11, market_cap_change_24h: 1.5, bitcoin_dominance_percentage: 52 },
    "api.coingecko.com/api/v3/global": { data: { total_market_cap: { usd: 2e12 }, total_volume: { usd: 1e11 }, market_cap_percentage: { btc: 53, eth: 11 }, market_cap_change_percentage_24h_usd: -9 } },
    "fapi.binance.com": { lastFundingRate: "0.00010000" },
    "api.bybit.com": { result: { list: [{ fundingRate: "0.0002", fundingIntervalHour: "4" }] } },
    "www.okx.com": { data: [{ fundingRate: "-0.0001", fundingTime: "0", nextFundingTime: "28800000" }] },
    "mempool.space": { fastestFee: 4, hourFee: 2 },
    "blockstream.info": { 1: 3.5, 6: 1.5 },
    "api.exchange.coinbase.com": Array.from({ length: 40 }, (_, index) => [start + (39 - index) * day, 1, 1, 1, 139 - index, 1]),
    "api.kraken.com": { error: [], result: { last: 1, XXBTZUSD: Array.from({ length: 40 }, (_, index) => [start + index * day, "1", "1", "1", "200", "1", "1", 1]) } },
    "api.alternative.me": { data: Array.from({ length: 40 }, (_, index) => ({ value: String(50 - index), value_classification: "Neutral", timestamp: String(start + (39 - index) * day) })) },
    "stablecoins.llama.fi": { peggedAssets: [
      { symbol: "USDT", pegType: "peggedUSD", price: 0.5, circulating: { peggedUSD: 100 }, circulatingPrevDay: { peggedUSD: 100 }, circulatingPrevWeek: { peggedUSD: 80 }, circulatingPrevMonth: { peggedUSD: 200 } },
      { symbol: "EURC", pegType: "peggedEUR", price: 2, circulating: { peggedEUR: 10 }, circulatingPrevDay: { peggedEUR: 10 }, circulatingPrevWeek: { peggedEUR: 10 }, circulatingPrevMonth: { peggedEUR: 20 } }
    ] },
    "api.llama.fi/v2": Array.from({ length: 40 }, (_, index) => ({ date: start + index * day, tvl: 100 + index }))
  };
}

function mockCryptoFeeds(t) {
  const responses = cryptoResponses();
  const state = { blocked: [], requested: [] };
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    state.requested.push(url);
    if (state.blocked.some(part => url.includes(part))) return { ok: false, status: 429 };
    const key = Object.keys(responses).find(part => url.includes(part));
    assert(key, `Unexpected crypto request: ${url}`);
    return { ok: true, json: async () => responses[key] };
  };
  return state;
}

const collectCrypto = (previous, options) => globalThis.SentinelCrypto.collect(previous, () => {}, options);

test("reads every crypto feed and leaves stablecoins out of breadth", async t => {
  mockCryptoFeeds(t);
  const { feeds, breadth, source } = await collectCrypto(null);
  assert.deepEqual([source.liveCount, source.failures.length], [8, 0]);
  assert.deepEqual(breadth, { rising: 10, total: 19 });
  assert.equal(feeds.coins.data[0].trend.length, 42);
  assert.deepEqual([feeds.coins.data[0].trend[0], feeds.coins.data[0].trend.at(-1)], [0, 167]);
  assert.deepEqual([feeds.sentiment.data.value, feeds.sentiment.data.week, feeds.sentiment.data.month], [50, 43, 20]);
  assert.deepEqual([feeds.history.data[0].y, feeds.history.data.at(-1).y], [100, 139]);
  assert.equal(feeds.stablecoins.data.supply, 120);
  assert.equal(Math.round(feeds.stablecoins.data.change7d), 20);
  assert.equal(Math.round(feeds.stablecoins.data.change30d), -50);
  assert.equal(feeds.funding.data.annualPercent.toFixed(2), "10.95");
  assert.equal(feeds.tvl.data.change7d.toFixed(2), "5.30");
});

test("switches to backup crypto providers when the first ones fail", async t => {
  const state = mockCryptoFeeds(t);
  state.blocked = ["coingecko.com/api/v3/coins", "coinpaprika.com/v1/global", "binance", "mempool", "coinbase"];
  let { feeds } = await collectCrypto(null);
  assert.deepEqual([feeds.coins, feeds.global, feeds.funding, feeds.fees, feeds.history].map(feed => feed.provider), ["CoinPaprika", "CoinGecko", "Bybit", "Blockstream", "Kraken"]);
  assert.equal(feeds.global.data.change24h, null, "CoinGecko's unreliable total change must not be shown");
  assert.equal(feeds.funding.data.intervalHours, 4);
  state.blocked.push("bybit");
  ({ feeds } = await collectCrypto(null));
  assert.deepEqual([feeds.funding.provider, feeds.funding.data.intervalHours, feeds.funding.data.ratePercent], ["OKX", 8, -0.01]);
});

test("keeps the last good crypto values and dates them", async t => {
  const state = mockCryptoFeeds(t);
  const now = Date.parse("2026-12-30T12:00:00Z");
  const minutes = count => now + count * 60000;
  const first = await collectCrypto(null, { now });

  state.requested = [];
  state.blocked = ["coingecko"];
  const brief = await collectCrypto(first, { now: minutes(2) });
  assert.deepEqual([brief.feeds.coins.status, brief.feeds.coins.provider, brief.feeds.coins.updatedAt], ["saved", "CoinGecko", first.feeds.coins.updatedAt]);
  assert.deepEqual(brief.source.failures.map(item => item.key), ["coins"]);
  assert(!state.requested.some(url => /llama|alternative|coinbase/.test(url)), "Hourly feeds must not be requested every two minutes");

  const longer = await collectCrypto(brief, { now: minutes(12) });
  assert.deepEqual([longer.feeds.coins.status, longer.feeds.coins.provider], ["live", "CoinPaprika"]);

  state.requested = [];
  await collectCrypto(first, { now: minutes(2), force: true });
  assert(state.requested.some(url => url.includes("alternative")), "A manual refresh must request every feed");

  state.blocked = [""];
  await assert.rejects(collectCrypto(first, { now: minutes(90) }), /No crypto feed could be reached/);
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
