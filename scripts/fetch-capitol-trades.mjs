import { delay, fetchWithRetry, isMainModule, reportProgress, saveDataset } from "./lib/collector.mjs";

const API_URL = "https://www.capitolexposed.com/api/v1";
const SITE_URL = "https://www.capitolexposed.com";
const WINDOW_DAYS = 90;
const PAGE_SIZE = 100;
const MAX_TRADE_PAGES = 100;
const MAX_MEMBER_PAGES = 40;
const MINIMUM_TRADES = 100;
// The anonymous API allows 60 requests a minute. A full run needs roughly 25.
const REQUEST_DELAY_MS = 500;

const COLUMN_DEFINITIONS = [
  { key: "politicianName", label: "Politician" },
  { key: "issuerName", label: "Traded Issuer" },
  { key: "publishedDisplay", label: "Published" },
  { key: "tradedDisplay", label: "Traded" },
  { key: "reportingGap", label: "Filed After" },
  { key: "ownerDisplay", label: "Owner" },
  { key: "typeDisplay", label: "Type" },
  { key: "sizeDisplay", label: "Size" },
  { key: "price", label: "Price" }
];
const PARTIES = { D: "democrat", R: "republican", I: "independent" };
const TYPES = { purchase: "buy", sale: "sell" };

const isoDate = value => /^\d{4}-\d{2}-\d{2}/.exec(String(value || ""))?.[0] || "";
const capitalize = value => value ? value[0].toUpperCase() + value.slice(1) : "";

function displayDate(value) {
  return new Date(`${value}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function compactAmount(value) {
  if (value >= 1e6) return `${Number((value / 1e6).toFixed(1))}M`;
  if (value >= 1e3) return `${Math.round(value / 1e3)}K`;
  return String(value);
}

export function normalizeTrade(trade, member, sourcePage) {
  const type = TYPES[trade.transaction_type];
  const tradedAt = isoDate(trade.transaction_date);
  const publishedAt = isoDate(trade.disclosure_date) || isoDate(trade.ingested_at);
  const politicianName = String(member?.name || trade.member_name || "").trim();
  if (!trade.id || !type || !tradedAt || !publishedAt || !politicianName) return null;

  const nameParts = politicianName.replace(/,?\s+(?:Jr|Sr|II|III|IV)\.?$/i, "").split(/\s+/);
  const ticker = String(trade.ticker || "").toUpperCase();
  const low = Number(trade.amount_min) || 0;
  const high = Number(trade.amount_max) || 0;
  const reportingGap = Math.max(0, Math.round((Date.parse(publishedAt) - Date.parse(tradedAt)) / 86400000));
  return {
    id: String(trade.id),
    politicianId: String(member?.bioguide_id || trade.member_slug || trade.member_id),
    politicianName,
    firstName: nameParts[0],
    lastName: nameParts.at(-1),
    party: PARTIES[member?.party] || "",
    chamber: String(member?.chamber || "").toLowerCase(),
    state: String(member?.state || "").toLowerCase(),
    dateOfBirth: "",
    gender: "",
    issuerName: String(trade.asset_description || ticker || "Unknown asset").trim(),
    issuerTicker: ticker,
    sector: "",
    publishedAt,
    publishedDisplay: displayDate(publishedAt),
    tradedAt,
    tradedDisplay: displayDate(tradedAt),
    reportingGap,
    filedAfterDisplay: `${reportingGap} days`,
    owner: String(trade.owner || ""),
    ownerDisplay: capitalize(String(trade.owner || "")) || "Not disclosed",
    type,
    typeExtended: null,
    typeDisplay: type,
    sizeDisplay: high > 0 ? `${compactAmount(low)}–${compactAmount(high)}` : "Not disclosed",
    estimatedValue: high > 0 ? Math.round((low + high) / 2) : 0,
    price: null,
    priceDisplay: "N/A",
    comment: null,
    politicianUrl: trade.member_slug ? `${SITE_URL}/members/${encodeURIComponent(trade.member_slug)}` : SITE_URL,
    issuerUrl: "",
    tradeUrl: String(trade.source_url || trade.filing_url || ""),
    sourcePage
  };
}

export async function fetchPage(resource, page, options = {}) {
  const url = `${API_URL}/${resource}?per_page=${PAGE_SIZE}&page=${page}`;
  const json = await fetchWithRetry(url, {
    label: `CapitolExposed ${resource} page ${page}`,
    headers: { Accept: "application/json" },
    parse: response => response.json(),
    ...options
  });
  if (!Array.isArray(json?.data)) throw new Error(`CapitolExposed ${resource} page ${page} contained no data array; the API format may have changed.`);
  return { rows: json.data, hasMore: Boolean(json.meta?.has_more), updatedAt: json.meta?.timestamp || null };
}

export async function collectTrades({ now = Date.now(), requestDelayMs = REQUEST_DELAY_MS, fetchOptions } = {}) {
  const cutoff = new Date(now - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const rawTrades = [];
  let page = 0;
  let result;
  let crossedCutoff = false;
  reportProgress("connecting", 0, 1, "Connecting to the CapitolExposed disclosure API…");
  // The feed is ordered by transaction date, newest first, so the first older row ends the window.
  do {
    if (page) await delay(requestDelayMs);
    page += 1;
    result = await fetchPage("trades", page, fetchOptions);
    rawTrades.push(...result.rows.map(trade => ({ trade, page })));
    crossedCutoff = result.rows.some(trade => isoDate(trade.transaction_date) && isoDate(trade.transaction_date) < cutoff);
    reportProgress("pages", page, page + 1, `Fetched trades page ${page} (${rawTrades.length} rows so far).`);
  } while (result.hasMore && result.rows.length && !crossedCutoff && page < MAX_TRADE_PAGES);
  if (result.hasMore && !crossedCutoff) throw new Error(`The ${WINDOW_DAYS}-day boundary was not reached after ${page} pages; refusing to publish an incomplete result.`);
  const sourceUpdatedAt = result.updatedAt;

  const members = new Map();
  let memberPage = 0;
  do {
    await delay(requestDelayMs);
    memberPage += 1;
    result = await fetchPage("members", memberPage, fetchOptions);
    result.rows.forEach(member => members.set(member.slug, member));
    reportProgress("members", memberPage, memberPage + 1, `Loaded ${members.size} member profiles.`);
  } while (result.hasMore && result.rows.length && memberPage < MAX_MEMBER_PAGES);

  const inWindow = rawTrades.filter(({ trade }) => TYPES[trade.transaction_type] && !(isoDate(trade.transaction_date) < cutoff));
  const normalized = inWindow.map(({ trade, page: sourcePage }) => normalizeTrade(trade, members.get(trade.member_slug), sourcePage)).filter(Boolean);
  const skipped = inWindow.length - normalized.length;
  if (skipped) console.warn(`Skipped ${skipped} malformed trade record(s).`);
  if (skipped > inWindow.length * 0.05) throw new Error(`${skipped} of ${inWindow.length} trades were malformed; the API format may have changed.`);

  const trades = [...new Map(normalized.map(trade => [trade.id, trade])).values()]
    .sort((left, right) => right.publishedAt.localeCompare(left.publishedAt) || right.id.localeCompare(left.id));
  if (trades.length < MINIMUM_TRADES) throw new Error(`Only ${trades.length} trades were found; refusing to publish an incomplete result.`);

  return {
    source: {
      provider: "Data from CapitolExposed",
      url: `${SITE_URL}/trades`,
      upstream: "Official House and Senate disclosure records",
      fetchedAt: new Date(now).toISOString(),
      sourceUpdatedAt,
      window: `${WINDOW_DAYS} days`,
      transactionTypes: Object.values(TYPES),
      pageSize: PAGE_SIZE,
      pagesFetched: page,
      rowCount: trades.length,
      updateIntervalHours: 12
    },
    columns: COLUMN_DEFINITIONS,
    trades
  };
}

if (isMainModule(import.meta.url)) {
  const payload = await collectTrades();
  const outputPath = await saveDataset("capitol-trades.json", payload);
  const { pagesFetched, rowCount } = payload.source;
  reportProgress("saving", pagesFetched, pagesFetched, `Saved ${rowCount} congressional trades.`);
  console.log(`Saved ${rowCount} congressional trades from ${pagesFetched} pages to ${outputPath}.`);
}
