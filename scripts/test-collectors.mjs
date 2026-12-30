import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectFeeds, fetchWithRetry, RetryableError } from "./lib/collector.mjs";
import { collectTrades, normalizeTrade } from "./fetch-capitol-trades.mjs";
import { extractMembers } from "./fetch-committee-memberships.mjs";
import { normalizeAuction, parseFredCSV } from "./fetch-economy.mjs";
import { daysToFetch, mergeHourly, parseTrends } from "./fetch-internet.mjs";
import { fetchTreasury } from "./fetch-rates.mjs";
import { SOURCES, updateSource } from "./update-data.mjs";
import "../feed-loader.js";
import "../crypto-collectors.js";
import "../insight-collectors.js";
import "../insight-boards.js";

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

test("a failed feed inside a snapshot keeps its dated copy", async () => {
  const now = new Date("2026-12-30T10:00:00Z");
  const previous = { broken: { fetchedAt: "2026-12-29T10:00:00Z", value: 1 } };
  const fail = () => { throw new Error("offline"); };
  const { feeds, missing } = await collectFeeds({ working: () => ({ value: 2 }), broken: fail, fresh: fail }, previous, { now });
  assert.deepEqual(feeds, { working: { fetchedAt: now.toISOString(), value: 2 }, broken: previous.broken });
  assert.deepEqual(missing, ["fresh"]);
  await assert.rejects(collectFeeds({ broken: fail }, previous, { now }), /Every feed failed/);
});

test("reads economic series and auction results", () => {
  const rows = Array.from({ length: 12 }, (_, index) => `2026-01-${String(index + 10)},${index}`);
  const points = parseFredCSV(`observation_date,VIXCLS\n2026-01-01,\n2026-01-02,.\n${rows.join("\n")}\n`, "VIXCLS");
  assert.deepEqual([points.length, points[0]], [12, ["2026-01-10", 0]]);
  assert.throws(() => parseFredCSV("<html>Busy</html>", "VIXCLS"), /unexpected document/);
  const auction = normalizeAuction({ securityDescription: "2-Year Note", auctionDate: "2026-12-28T00:00:00", offeringAmount: "69000000000", highYield: "4.864", bidToCoverRatio: "2.47", subtotalCompetitiveParAwardedInsideOfOfferingAmount: "200", indirectBiddersCompetitiveParAwarded: "112" });
  assert.deepEqual(auction, { security: "2-Year Note", date: "2026-12-28", amount: 69e9, rate: 4.864, rateType: "yield", bidToCover: 2.47, indirectShare: 56 });
  assert.equal(normalizeAuction({ securityTerm: "4-Week", securityType: "Bill", auctionDate: "2026-12-31", offeringAmount: "" }).amount, null);
});

test("extends saved internet history without losing complete hours", () => {
  const hour = 3600000;
  const now = 1000 * 24 * hour;
  const at = offset => now - offset * hour;
  const readings = [[at(2) + 1, 10], [at(1), 20], [at(1) + 5, 40], [at(0), 50], [at(0), 0]];
  assert.deepEqual(mergeHourly(readings, [[at(24 * 31), 1], [at(5), 7], [at(2), 9], [at(1), 99]], now), [[at(5), 7], [at(2), 9], [at(1), 30], [at(0), 50]]);
  const saved = new Map([["2026-12-29", 1], ["2026-12-28", 1], ["2026-12-27", 1]]);
  assert.deepEqual(daysToFetch(new Date("2026-12-30T10:00:00Z"), saved, 3), ["2026-12-29", "2026-12-28", "2026-12-26"]);
});

test("reads Google Trends, largest first, and keeps only secure links", () => {
  const item = (title, traffic, url) => `<item><title>${title}</title><ht:approx_traffic>${traffic}</ht:approx_traffic><ht:news_item><ht:news_item_title>News &amp;#39;x&amp;#39;</ht:news_item_title><ht:news_item_url>${url}</ht:news_item_url></ht:news_item></item>`;
  const trends = parseTrends(`<rss>${item("a &amp; b", "200+", "javascript:alert(1)")}${item("big", "2,000+", "https://example.com/")}</rss>`);
  assert.deepEqual(trends.map(trend => [trend.title, trend.traffic, trend.url]), [["big", "2,000+", "https://example.com/"], ["a & b", "200+", null]]);
  assert.throws(() => parseTrends("<rss></rss>"), /no searches/);
});

const boardTools = {
  escapeHTML: value => String(value ?? "").replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`),
  formatMacroDate: value => String(value).slice(0, 10), formatSignedPercent: value => `${value}%`, changeTone: () => "",
  feedTile: (feed, label, build) => feed.data ? `[${label}: ${build(feed.data).value}]` : `[${label}: none]`
};

function mockInsightFeeds(t) {
  const day = 86400000;
  const now = Date.parse("2026-12-30T12:00:00Z");
  const date = offset => new Date(now - offset * day).toISOString().slice(0, 10);
  const state = { now, blocked: [], snapshots: {} };
  const position = (code, offset, long) => ({ code, date: `${date(offset)}T00:00:00.000`, total: "1000", long: String(long), short: "100" });
  // Two reports in one week, as happens around holidays; the change must skip the newest one's neighbour.
  const history = code => [...Array.from({ length: 30 }, (_, index) => position(code, 30 * 7 - index * 7 + 9, 100 + index)), position(code, 11, 300), position(code, 9, 200)];
  const daily = Array.from({ length: 10 }, (_, index) => ({ offset: 10 - index, value: index === 9 ? 200 : 100 }));
  const responses = {
    "gpe5-46if": ["13874A", "209742", "239742", "1170E1", "042601", "043602"].flatMap(history),
    "72hh-3qpy": ["067651", "088691", "084691", "085692"].flatMap(history),
    "debt_to_penny": { data: Array.from({ length: 375 }, (_, index) => ({ record_date: date(375 - index), tot_pub_debt_out_amt: String(40e12 + index * 1e9), debt_held_public_amt: "30000000000000" })) },
    "avg_interest_rates": { data: [{ record_date: "2026-11-30", avg_interest_rate_amt: "3.5" }] },
    "npmjs.org": { downloads: daily.map(({ offset, value }) => ({ day: date(offset), downloads: value })) },
    "aggregate/all-projects": { items: daily.map(({ offset, value }) => ({ timestamp: `${date(offset).replaceAll("-", "")}00`, views: value })) },
    "top/en.wikipedia/all-access/2026/12/28": { items: [{ year: "2026", month: "12", day: "28", articles: [{ article: "Main_Page", views: 9 }, { article: "Special:Search", views: 8 }, { article: "Avengers:_Doomsday", views: 7 }] }] }
  };
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    if (state.blocked.some(part => url.includes(part))) return { ok: false, status: 503 };
    if (url.startsWith("./data/")) return { ok: true, json: async () => state.snapshots[url.slice(7)] };
    const key = Object.keys(responses).find(part => url.includes(part));
    return key ? { ok: true, json: async () => responses[key] } : { ok: false, status: 404 };
  };
  return state;
}

test("reads positions, debt, and web activity", async t => {
  const state = mockInsightFeeds(t);
  state.snapshots = { "economy.json": { feeds: { vix: {} } }, "internet.json": { feeds: { steam: {} } } };
  const { SentinelInsights } = globalThis;
  const [economy, internet] = await Promise.all([SentinelInsights.economy(null, () => {}, { now: state.now }), SentinelInsights.internet(null, () => {}, { now: state.now })]);
  assert.deepEqual([economy.source.failures, internet.source.failures], [[], []]);
  const [stock] = economy.feeds.positions.data.markets;
  assert.deepEqual([stock.name, stock.net, stock.change, stock.share, stock.low, stock.high, stock.rangePosition], ["S&P 500", 100, 71, 10, 0, 200, 50]);
  assert.equal(economy.feeds.debt.data.added, 364e9);
  assert.equal(economy.feeds.interest.data.rate, 3.5);
  assert.equal(internet.feeds.npm.data.at(-1).y, 200);
  assert.deepEqual([internet.feeds.articles.data.date, internet.feeds.articles.data.articles.map(item => item.title)], ["2026-12-28", ["Avengers: Doomsday"]]);
});

test("draws every board from the bundled snapshots, and without them", async t => {
  const state = mockInsightFeeds(t);
  const { SentinelInsights, SentinelBoards } = globalThis;
  state.snapshots = Object.fromEntries(await Promise.all(["economy.json", "internet.json"].map(async file => [file, JSON.parse(await readFile(join(dataDirectory, file), "utf8"))])));
  const trend = { title: "<img src=x onerror=alert(1)>", traffic: "200+", headline: "News", url: "https://example.com/" };
  state.snapshots["internet.json"].feeds.trends = { fetchedAt: new Date().toISOString(), url: "https://trends.google.com/trending", regions: { SE: [trend], US: [trend] } };
  const collect = async () => ({ economy: await SentinelInsights.economy(null, () => {}, { now: state.now }), internet: await SentinelInsights.internet(null, () => {}, { now: state.now }) });
  const draw = ({ economy, internet }) => Object.fromEntries(["stress", "positions", "debt", "internet"].map(name => [name, SentinelBoards[name](name === "internet" ? internet : economy, boardTools).html]));
  const full = draw(await collect());
  for (const [name, html] of Object.entries(full)) assert(!/: none\]|undefined|NaN|\[object/.test(html), `${name} board has a gap: ${html.match(/.{60}(: none\]|undefined|NaN|\[object).{20}/)?.[0]}`);
  assert.match(full.stress, /Warning lights: \d of 5 on/);
  assert(!full.internet.includes("<img"), "Text from other sites must be escaped");

  state.blocked = ["./data/", "gpe5-46if"];
  const partial = draw(await collect());
  assert.match(partial.stress, /VIX|Stock volatility: none/);
  assert.match(partial.positions, /unavailable right now/);
  assert.match(partial.debt, /US government debt: \$40\.37T/);
  assert.match(partial.internet, /Steam users online: none/);
  for (const html of Object.values(partial)) assert(!/undefined|NaN/.test(html));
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
