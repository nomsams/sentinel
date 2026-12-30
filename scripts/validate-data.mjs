import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FRED_SERIES } from "./fetch-economy.mjs";
import { isMainModule } from "./lib/collector.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const validTimestamp = value => Number.isFinite(Date.parse(value));

function validateOpenInsider(openinsider) {
  assert(validTimestamp(openinsider.source?.fetchedAt), "OpenInsider fetchedAt is invalid");
  assert.equal(openinsider.sections?.length, 5, "OpenInsider must contain five lists");
  const rows = openinsider.sections.flatMap(section => section.rows || []);
  assert(rows.length >= 5, "OpenInsider contains too few rows for the dashboard");
  assert.equal(rows.length, openinsider.source.rowCount, "OpenInsider row count does not match metadata");
  assert(rows.every(row => row.ticker && row.company && row.tradeDate && row.tradeType), "OpenInsider contains an incomplete row");
  return `${rows.length} insider rows`;
}

function validateCapitol(capitol) {
  assert(validTimestamp(capitol.source?.fetchedAt), "Congressional trades fetchedAt is invalid");
  assert(capitol.trades?.length >= 100, "Congressional trades contain too few rows for the dashboard");
  assert.equal(capitol.trades.length, capitol.source.rowCount, "Congressional trade count does not match metadata");
  assert.equal(new Set(capitol.trades.map(trade => trade.id)).size, capitol.trades.length, "Congressional trades contain duplicate transaction IDs");
  assert(capitol.trades.every(trade => trade.sourcePage >= 1 && trade.sourcePage <= capitol.source.pagesFetched), "A congressional trade has an invalid source page");
  assert(capitol.trades.every(trade => trade.id && trade.politicianId && trade.politicianName && trade.issuerName && trade.publishedAt && trade.tradedAt), "Congressional trades contain an incomplete row");
  assert(capitol.trades.every(trade => ["buy", "sell"].includes(trade.type)), "Congressional trades contain an unexpected transaction type");
  return `${capitol.trades.length} congressional trades`;
}

function validateCommittees(committees) {
  assert(validTimestamp(committees.source?.fetchedAt), "Committee fetchedAt is invalid");
  assert(committees.members?.length >= 50, "Committee roster contains too few members for the dashboard");
  assert.equal(committees.members.length, committees.source.memberCount, "Committee member count does not match metadata");
  const assignments = committees.members.reduce((total, member) => total + (member.committees?.length || 0), 0);
  assert.equal(assignments, committees.source.assignmentCount, "Committee assignment count does not match metadata");
  assert.equal(new Set(committees.members.map(member => `${member.chamber}:${member.normalizedName}`)).size, committees.members.length, "Committee roster contains duplicate member keys");
  assert(committees.members.every(member => member.name && member.normalizedName && member.chamber && member.committees?.length), "Committee roster contains an incomplete member");
  return `${committees.members.length} lawmakers, ${assignments} committee assignments`;
}

function validateRates(rates) {
  assert(validTimestamp(rates.source?.fetchedAt), "Rates fetchedAt is invalid");
  const { treasury, riksPolicy, riksCurve, riksFX, usInflation } = rates.feeds || {};
  assert(treasury?.body?.match(/<d:BC_10YEAR\b[^>]*>[\d.]+/g)?.length >= 20, "The Treasury feed is missing 10-year yields");
  const hasSeries = (feed, id) => Array.isArray(feed?.body) && feed.body.some(row => row.seriesId === id && Number.isFinite(row.value));
  assert(hasSeries(riksPolicy, "SECBREPOEFF"), "The Riksbank feed is missing the policy rate");
  assert(["SEGVB2YC", "SEGVB5YC", "SEGVB7YC", "SEGVB10YC"].every(id => hasSeries(riksCurve, id)), "The Riksbank feed is missing government bond yields");
  assert(hasSeries(riksFX, "SEKEURPMI"), "The Riksbank feed is missing EUR/SEK");
  assert(usInflation?.body?.trim().split(/\r?\n/).length >= 14, "The FRED feed has too few months for an annual change");
  return `${Object.keys(rates.feeds).length} official rate feeds`;
}

function validateEconomy(economy) {
  assert(validTimestamp(economy.source?.fetchedAt), "Economy fetchedAt is invalid");
  const { auctions, ...series } = economy.feeds || {};
  assert.deepEqual(Object.keys(series).sort(), Object.keys(FRED_SERIES).sort(), "The economy snapshot must contain every FRED series");
  for (const [name, feed] of Object.entries(series)) {
    assert(feed.points?.length >= 12, `${name} has too few observations`);
    assert(feed.points.every(([date, value], index) => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(value) && (!index || date > feed.points[index - 1][0])), `${name} contains an invalid observation`);
  }
  assert(auctions?.recent?.length >= 3, "The auction feed has too few results");
  assert([...auctions.recent, ...auctions.upcoming].every(row => row.security && /^\d{4}-\d{2}-\d{2}$/.test(row.date)), "The auction feed contains an incomplete row");
  return `${Object.keys(series).length} economic series, ${auctions.upcoming.length} upcoming and ${auctions.recent.length} recent auctions`;
}

function validateInternet(internet) {
  assert(validTimestamp(internet.source?.fetchedAt), "Internet activity fetchedAt is invalid");
  const feeds = internet.feeds || {};
  // These sites are unofficial extras, so the board works with whichever ones are available.
  const checks = {
    steam: feed => feed.online > 0 && feed.hourly?.length >= 24 && feed.games?.length >= 5,
    github: feed => feed.newestId > 1e9 && feed.daily?.length >= 1,
    trends: feed => Object.values(feed.regions || {}).length > 0 && Object.values(feed.regions).every(items => items.length && items.every(item => item.title)),
    sites: feed => feed.ranks?.length >= 5 && feed.ranks.every(site => site.rank > 0),
    pornhub: feed => feed.reports?.length > 0 && feed.reports.every(report => report.title && report.url.startsWith("https://www.pornhub.com/insights/"))
  };
  const names = Object.keys(feeds);
  assert(names.length >= 2, "The internet snapshot has too few feeds");
  for (const name of names) assert(validTimestamp(feeds[name].fetchedAt) && checks[name]?.(feeds[name]), `The ${name} feed is incomplete`);
  return `${names.length} internet activity feeds (${names.join(", ")})`;
}

const VALIDATORS = {
  "economy.json": validateEconomy,
  "internet.json": validateInternet,
  "rates.json": validateRates,
  "openinsider.json": validateOpenInsider,
  "capitol-trades.json": validateCapitol,
  "committee-memberships.json": validateCommittees
};

/** Throws when the snapshot is unusable; otherwise returns a short description and its timestamp. */
export async function validateDataset(fileName, directory = resolve(root, "data")) {
  const payload = JSON.parse(await readFile(resolve(directory, fileName), "utf8"));
  return { summary: VALIDATORS[fileName](payload), fetchedAt: payload.source.fetchedAt };
}

if (isMainModule(import.meta.url)) {
  for (const fileName of Object.keys(VALIDATORS)) {
    const { summary, fetchedAt } = await validateDataset(fileName);
    console.log(`${fileName}: ${summary}, fetched ${fetchedAt}`);
  }
}
