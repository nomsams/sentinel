/**
 * Bundles official rate feeds that browsers cannot read directly because the providers send no CORS
 * headers. Responses are stored as received so macro-collectors.js can parse them like live ones.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fetchWithRetry, isMainModule, reportProgress, saveDataset } from "./lib/collector.mjs";

const TREASURY_URL = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value=";
const RIKSBANK_URL = "https://api.riksbank.se/swea/v1/Observations/Latest/ByGroup/";
const TREASURY_ENTRIES = 45;

const extractEntries = xml => xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];

/** The feed covers one calendar year, so early in January the previous year is needed as well. */
export async function fetchTreasury(now, load = url => fetchWithRetry(url, { label: "US Treasury", timeoutMs: 60000 })) {
  const year = now.getUTCFullYear();
  const url = `${TREASURY_URL}${year}`;
  const xml = await load(url);
  let entries = extractEntries(xml);
  if (entries.length < TREASURY_ENTRIES) entries = [...extractEntries(await load(`${TREASURY_URL}${year - 1}`)), ...entries];
  if (!entries.length) throw new Error("US Treasury returned no yield-curve entries.");
  const header = xml.match(/<feed\b[^>]*>/)?.[0];
  if (!header) throw new Error("US Treasury returned an unexpected document.");
  return { url, body: `<?xml version="1.0" encoding="utf-8"?>${header}${entries.slice(-TREASURY_ENTRIES).join("")}</feed>` };
}

async function fetchRiksbank(group) {
  const url = `${RIKSBANK_URL}${group}`;
  const body = await fetchWithRetry(url, { label: "Riksbank", parse: response => response.json() });
  if (!Array.isArray(body) || !body.length) throw new Error(`Riksbank group ${group} was empty.`);
  return { url, body };
}

async function fetchInflation(now) {
  const start = new Date(Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCSL&cosd=${start}`;
  const body = await fetchWithRetry(url, { label: "FRED" });
  if (!/^\S+,CPIAUCSL/.test(body)) throw new Error("FRED returned an unexpected document.");
  return { url, body };
}

const FEEDS = {
  treasury: fetchTreasury,
  riksPolicy: () => fetchRiksbank(2),
  riksCurve: () => fetchRiksbank(7),
  riksFX: () => fetchRiksbank(130),
  usInflation: fetchInflation
};

async function main() {
  const now = new Date();
  const names = Object.keys(FEEDS);
  const previous = await readFile(fileURLToPath(new URL("../data/rates.json", import.meta.url)), "utf8").then(JSON.parse).catch(() => null);
  reportProgress("connecting", 0, names.length, "Requesting official rate feeds…");
  const results = await Promise.allSettled(names.map(name => FEEDS[name](now)));

  const feeds = {};
  results.forEach((result, index) => {
    const name = names[index];
    if (result.status === "fulfilled") {
      feeds[name] = { fetchedAt: now.toISOString(), ...result.value };
      return;
    }
    if (!previous?.feeds?.[name]) throw result.reason;
    console.warn(`${name} failed; keeping its copy from ${previous.feeds[name].fetchedAt}. ${result.reason.message}`);
    feeds[name] = previous.feeds[name];
  });
  if (results.every(result => result.status === "rejected")) throw new Error(`Every rate feed failed. ${results[0].reason.message}`);

  // Dated by the oldest feed, so one that stops updating is eventually reported as stale.
  const fetchedAt = Object.values(feeds).map(feed => feed.fetchedAt).sort()[0];
  const outputPath = await saveDataset("rates.json", { source: { provider: "US Treasury, Sveriges Riksbank, FRED", fetchedAt, updateIntervalHours: 12 }, feeds });
  reportProgress("saving", names.length, names.length, `Saved ${names.length} official rate feeds.`);
  console.log(`Saved ${names.length} official rate feeds to ${outputPath}.`);
}

if (isMainModule(import.meta.url)) await main();
