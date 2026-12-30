import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const VALIDATORS = {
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
