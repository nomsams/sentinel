/**
 * Bundles US market-stress and labour-market series plus Treasury auctions. FRED and TreasuryDirect
 * send no CORS headers, so browsers cannot read them directly.
 */
import { collectFeeds, fetchWithRetry, isMainModule, readDataset, reportProgress, saveDataset } from "./lib/collector.mjs";

/** History in days: enough for a one-year comparison, and longer for monthly series. */
export const FRED_SERIES = {
  vix: { id: "VIXCLS", days: 400 },
  highYieldSpread: { id: "BAMLH0A0HYM2", days: 400 },
  investmentGradeSpread: { id: "BAMLC0A0CM", days: 400 },
  financialConditions: { id: "NFCI", days: 400 },
  initialClaims: { id: "ICSA", days: 760 },
  continuingClaims: { id: "CCSA", days: 760 },
  unemploymentRate: { id: "UNRATE", days: 1130 },
  payrolls: { id: "PAYEMS", days: 1130 },
  jobOpenings: { id: "JTSJOL", days: 1130 },
  recessionIndicator: { id: "SAHMREALTIME", days: 1130 },
  consumerSentiment: { id: "UMCSENT", days: 1130 },
  gasPrice: { id: "GASREGW", days: 400 }
};

const AUCTION_URL = "https://www.treasurydirect.gov/TA_WS/securities/";
const RECENT_AUCTIONS = 14;

export function parseFredCSV(csv, id) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (!header.endsWith(`,${id}`)) throw new Error(`FRED returned an unexpected document for ${id}.`);
  // FRED leaves the value empty (or ".") on holidays.
  const points = lines.map(line => line.split(",")).filter(([, value]) => value && value !== ".").map(([date, value]) => [date, Number(value)]);
  if (points.length < 12) throw new Error(`FRED returned only ${points.length} observations for ${id}.`);
  return points;
}

async function fetchSeries({ id, days }, now) {
  const start = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const csv = await fetchWithRetry(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${start}`, { label: `FRED ${id}` });
  return { url: `https://fred.stlouisfed.org/series/${id}`, points: parseFredCSV(csv, id) };
}

const amount = value => value === "" || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);

export function normalizeAuction(row) {
  const awarded = amount(row.subtotalCompetitiveParAwardedInsideOfOfferingAmount);
  const indirect = amount(row.indirectBiddersCompetitiveParAwarded);
  return {
    security: row.securityDescription || `${row.securityTerm} ${row.type || row.securityType}`,
    date: String(row.competitiveAuctionCloseDate || row.auctionDate || "").slice(0, 10),
    amount: amount(row.offeringAmount),
    rate: amount(row.highYield) ?? amount(row.highRate) ?? amount(row.highDiscountMargin),
    rateType: amount(row.highYield) !== null ? "yield" : amount(row.highRate) !== null ? "discount rate" : amount(row.highDiscountMargin) !== null ? "discount margin" : null,
    bidToCover: amount(row.bidToCoverRatio),
    indirectShare: awarded > 0 && indirect !== null ? Number((indirect / awarded * 100).toFixed(1)) : null
  };
}

async function fetchAuctions() {
  const parse = async response => {
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("TreasuryDirect returned an unexpected document.");
    return rows.map(normalizeAuction).filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date));
  };
  const [upcoming, recent] = await Promise.all([
    fetchWithRetry(`${AUCTION_URL}upcoming?format=json`, { label: "TreasuryDirect upcoming", parse }),
    fetchWithRetry(`${AUCTION_URL}auctioned?format=json&days=21`, { label: "TreasuryDirect results", parse })
  ]);
  const completed = recent.filter(row => row.bidToCover !== null).sort((a, b) => b.date.localeCompare(a.date)).slice(0, RECENT_AUCTIONS);
  if (completed.length < 3) throw new Error("TreasuryDirect returned too few auction results.");
  return { url: "https://www.treasurydirect.gov/auctions/", upcoming: upcoming.sort((a, b) => a.date.localeCompare(b.date)), recent: completed };
}

async function main() {
  const now = new Date();
  const loaders = {
    ...Object.fromEntries(Object.entries(FRED_SERIES).map(([name, series]) => [name, () => fetchSeries(series, now)])),
    auctions: fetchAuctions
  };
  const total = Object.keys(loaders).length;
  reportProgress("connecting", 0, total, "Requesting economic series and Treasury auctions…");
  const { feeds, missing } = await collectFeeds(loaders, (await readDataset("economy.json"))?.feeds, { now });
  if (missing.length) throw new Error(`No usable copy of: ${missing.join(", ")}.`);
  // Dated by the oldest feed, so one that stops updating is eventually reported as stale.
  const fetchedAt = Object.values(feeds).map(feed => feed.fetchedAt).sort()[0];
  const outputPath = await saveDataset("economy.json", { source: { provider: "FRED, TreasuryDirect", fetchedAt, updateIntervalHours: 12 }, feeds }, { compact: true });
  reportProgress("saving", total, total, `Saved ${total} economic feeds.`);
  console.log(`Saved ${total} economic feeds to ${outputPath}.`);
}

if (isMainModule(import.meta.url)) await main();
