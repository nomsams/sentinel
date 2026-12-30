/**
 * Bundles internet-activity statistics from sites that browsers cannot read directly, and keeps the
 * history that those sites do not publish. Every feed is optional: one that fails keeps its last copy.
 */
import { collectFeeds, delay, fetchWithRetry, isMainModule, readDataset, reportProgress, saveDataset } from "./lib/collector.mjs";

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_DAYS = 30;
const SITES = [
  ["google.com", "Google"], ["youtube.com", "YouTube"], ["facebook.com", "Facebook"], ["instagram.com", "Instagram"],
  ["tiktok.com", "TikTok"], ["netflix.com", "Netflix"], ["wikipedia.org", "Wikipedia"], ["reddit.com", "Reddit"],
  ["x.com", "X"], ["github.com", "GitHub"], ["spotify.com", "Spotify"], ["chatgpt.com", "ChatGPT"],
  ["claude.ai", "Claude"], ["twitch.tv", "Twitch"], ["steampowered.com", "Steam"], ["pornhub.com", "Pornhub"]
];
const json = response => response.json();
const isoDay = time => new Date(time).toISOString().slice(0, 10);

export function decodeXML(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  return String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (entity, hex, decimal, name) => hex ? String.fromCodePoint(parseInt(hex, 16)) : decimal ? String.fromCodePoint(Number(decimal)) : named[name] ?? entity).trim();
}

const tag = (xml, name) => decodeXML(xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]);
const items = xml => xml.match(/<item>[\s\S]*?<\/item>/g) || [];

/** Average the readings within each hour and extend the saved history with them. */
export function mergeHourly(readings, previous = [], now = Date.now()) {
  const hours = new Map();
  for (const [time, users] of readings) {
    if (!(time > 0) || !(users > 0)) continue;
    const hour = Math.floor(time / HOUR_MS) * HOUR_MS;
    const entry = hours.get(hour) || { sum: 0, count: 0 };
    entry.sum += users;
    entry.count += 1;
    hours.set(hour, entry);
  }
  // The first hour is usually cut short; the saved history has the complete one.
  const merged = new Map([...hours].map(([hour, { sum, count }]) => [hour, Math.round(sum / count)]));
  const firstHour = Math.min(...merged.keys());
  previous.forEach(([hour, users]) => { if (!merged.has(hour) || hour === firstHour) merged.set(hour, users); });
  return [...merged].filter(([hour]) => hour >= now - HISTORY_DAYS * DAY_MS).sort((a, b) => a[0] - b[0]);
}

async function fetchSteam(now, previous) {
  const count = value => Number(String(value ?? "").replace(/,/g, "")) || null;
  const [graph, live, ranking] = await Promise.all([
    fetchWithRetry("https://store.steampowered.com/stats/userdata.json", { label: "Steam users", parse: json }),
    fetchWithRetry("https://www.valvesoftware.com/about/stats", { label: "Valve totals", parse: json }).catch(error => { console.warn(error.message); return {}; }),
    fetchWithRetry("https://api.steampowered.com/ISteamChartsService/GetGamesByConcurrentPlayers/v1/", { label: "Steam games", parse: json })
  ]);
  const readings = graph?.[0]?.data || [];
  if (readings.length < 24) throw new Error("Steam returned too few user readings.");
  const top = (ranking?.response?.ranks || []).slice(0, 10);
  const query = encodeURIComponent(JSON.stringify({ ids: top.map(game => ({ appid: game.appid })), context: { language: "english", country_code: "US" }, data_request: {} }));
  const details = await fetchWithRetry(`https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${query}`, { label: "Steam names", parse: json });
  const names = new Map((details?.response?.store_items || []).map(item => [item.appid, item.name]));
  const lastDay = readings.filter(([time]) => time >= readings.at(-1)[0] - DAY_MS).map(([, users]) => users);
  return {
    url: "https://store.steampowered.com/charts/",
    readAt: new Date(readings.at(-1)[0]).toISOString(),
    online: readings.at(-1)[1], playing: count(live.users_ingame), onlineWithPlaying: count(live.users_online),
    peak24h: Math.max(...lastDay), average24h: Math.round(lastDay.reduce((sum, users) => sum + users, 0) / lastDay.length),
    hourly: mergeHourly(readings, previous?.hourly, now.getTime()),
    games: top.map(game => ({ name: names.get(game.appid) || `App ${game.appid}`, players: game.concurrent_in_game, peak: game.peak_in_game, url: `https://store.steampowered.com/app/${game.appid}/` }))
  };
}

/** The newest two days are always read again, then missing older ones, within GitHub's search limit. */
export function daysToFetch(now, saved, limit) {
  const days = Array.from({ length: HISTORY_DAYS }, (_, index) => isoDay(now.getTime() - (index + 1) * DAY_MS));
  return days.filter((day, index) => index < 2 || !saved.has(day)).slice(0, limit);
}

async function fetchGitHub(now, previous) {
  const token = process.env.GITHUB_TOKEN;
  const headers = { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  // Search returns partial counts for the whole site, so the size comes from repository numbers, which
  // GitHub hands out in order. They include private and deleted repositories.
  const events = await fetchWithRetry("https://api.github.com/events?per_page=100", { label: "GitHub events", headers, parse: json });
  const newestId = Math.max(previous?.newestId || 0, ...(Array.isArray(events) ? events : []).map(event => Number(event.repo?.id) || 0));
  if (newestId < 1e9) throw new Error("GitHub returned no repository numbers.");
  const saved = new Map(previous?.daily || []);
  for (const day of daysToFetch(now, saved, token ? 25 : 8)) {
    const result = await fetchWithRetry(`https://api.github.com/search/repositories?q=created:${day}&per_page=1`, { label: "GitHub search", headers, parse: json });
    if (result.total_count > 0 && !result.incomplete_results) saved.set(day, result.total_count);
  }
  const oldest = isoDay(now.getTime() - (HISTORY_DAYS + 1) * DAY_MS);
  return { url: "https://github.com/explore", newestId, daily: [...saved].filter(([day]) => day > oldest).sort((a, b) => a[0].localeCompare(b[0])) };
}

export function parseTrends(xml) {
  const trends = items(xml).map(item => {
    const news = item.match(/<ht:news_item>[\s\S]*?<\/ht:news_item>/)?.[0] || "";
    const url = tag(news, "ht:news_item_url");
    return { title: tag(item, "title"), traffic: tag(item, "ht:approx_traffic"), headline: tag(news, "ht:news_item_title"), url: /^https:\/\//.test(url) ? url : null };
  }).filter(item => item.title);
  if (!trends.length) throw new Error("Google Trends returned no searches.");
  return trends.sort((a, b) => (parseInt(b.traffic.replace(/\D/g, ""), 10) || 0) - (parseInt(a.traffic.replace(/\D/g, ""), 10) || 0)).slice(0, 10);
}

async function fetchTrends() {
  const regions = {};
  for (const region of ["SE", "US"]) {
    regions[region] = await fetchWithRetry(`https://trends.google.com/trending/rss?geo=${region}`, { label: `Google Trends ${region}`, parse: async response => parseTrends(await response.text()) });
  }
  return { url: "https://trends.google.com/trending", regions };
}

/** Tranco allows about one request a second, so sites are read one at a time. */
async function fetchSites(now, previous) {
  const saved = new Map((previous?.ranks || []).map(site => [site.domain, site]));
  const ranks = [];
  let failures = 0;
  for (const [domain, name] of SITES) {
    try {
      const { ranks: history } = await fetchWithRetry(`https://tranco-list.eu/api/ranks/domain/${domain}`, { label: `Tranco ${domain}`, parse: json, attempts: 3 });
      if (!history?.length) throw new Error(`Tranco has no rank for ${domain}.`);
      const [latest] = history;
      const earlier = history.find(entry => Date.parse(latest.date) - Date.parse(entry.date) >= 28 * DAY_MS);
      ranks.push({ domain, name, rank: latest.rank, date: latest.date, previousRank: earlier?.rank ?? null });
    } catch (error) {
      console.warn(error.message);
      failures += 1;
      if (saved.has(domain)) ranks.push(saved.get(domain));
    }
    await delay(1200);
  }
  if (failures > SITES.length / 2 || ranks.length < 5) throw new Error(`Tranco failed for ${failures} of ${SITES.length} sites.`);
  return { url: "https://tranco-list.eu/", ranks: ranks.sort((a, b) => a.rank - b.rank) };
}

async function fetchPornhub() {
  const xml = await fetchWithRetry("https://www.pornhub.com/insights/feed", { label: "Pornhub Insights" });
  const reports = items(xml).slice(0, 3).map(item => ({ title: tag(item, "title"), url: tag(item, "link"), date: new Date(tag(item, "pubDate")).toISOString().slice(0, 10) }))
    .filter(report => report.title && report.url.startsWith("https://www.pornhub.com/insights/"));
  if (!reports.length) throw new Error("Pornhub Insights returned no reports.");
  return { url: "https://www.pornhub.com/insights/", reports };
}

async function main() {
  const now = new Date();
  const loaders = { steam: fetchSteam, github: fetchGitHub, trends: fetchTrends, sites: fetchSites, pornhub: fetchPornhub };
  const total = Object.keys(loaders).length;
  reportProgress("connecting", 0, total, "Requesting internet activity statistics…");
  const { feeds } = await collectFeeds(loaders, (await readDataset("internet.json"))?.feeds, { now, concurrency: total });
  // Dated by the newest feed: these are optional extras, and the board shows the age of each one.
  const fetchedAt = Object.values(feeds).map(feed => feed.fetchedAt).sort().at(-1);
  const outputPath = await saveDataset("internet.json", { source: { provider: "Steam, GitHub, Google Trends, Tranco, Pornhub Insights", fetchedAt, updateIntervalHours: 12 }, feeds }, { compact: true });
  reportProgress("saving", total, total, `Saved ${Object.keys(feeds).length} internet activity feeds.`);
  console.log(`Saved ${Object.keys(feeds).length} internet activity feeds to ${outputPath}.`);
}

if (isMainModule(import.meta.url)) await main();
