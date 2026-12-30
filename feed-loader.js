/* Loads independent browser feeds: tries each provider in turn and keeps the last good value. */
(function attachSentinelFeeds(global) {
  "use strict";

  const REQUEST_TIMEOUT_MS = 15000;
  // A brief outage of the first provider keeps its value this long before a backup replaces it,
  // so one rate-limited request does not make the numbers jump between providers.
  const BACKUP_GRACE_MS = 10 * 60 * 1000;

  function number(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function percentChange(current, earlier) {
    return number(current) !== null && number(earlier) > 0 ? (current / earlier - 1) * 100 : null;
  }

  async function fetchJSON(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      throw error.name === "AbortError" ? new Error("timeout") : error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** `url` may be a list; `parse` then receives the responses in the same order. */
  const route = (provider, url, link, parse) => ({ provider, url, link, parse });

  async function loadFeed(definition, previous, { force, now }) {
    const age = previous?.data ? now - Date.parse(previous.updatedAt) : Infinity;
    if (!force && age >= 0 && age < definition.maxAge) return { ...previous, status: "live", error: null };
    const routes = typeof definition.routes === "function" ? definition.routes(now) : definition.routes;
    const failures = [];
    for (const [index, candidate] of routes.entries()) {
      if (index > 0 && previous?.provider === routes[0].provider && age < BACKUP_GRACE_MS) break;
      try {
        const response = await (Array.isArray(candidate.url) ? Promise.all(candidate.url.map(fetchJSON)) : fetchJSON(candidate.url));
        return { data: candidate.parse(response), provider: candidate.provider, link: candidate.link, updatedAt: new Date(now).toISOString(), status: "live", error: null };
      } catch (error) {
        failures.push(`${candidate.provider}: ${error.message}`);
      }
    }
    const error = failures.join("; ");
    return previous?.data ? { ...previous, status: "saved", error } : { data: null, provider: null, link: routes[0].link, updatedAt: null, status: "unavailable", error };
  }

  /** Load every feed, save the result in this browser under `storeKey`, and return it. */
  async function collect(storeKey, definitions, previous, progress = () => {}, { force = false, now = Date.now(), message = "Refreshing feeds…", summarize = () => ({}) } = {}) {
    const keys = Object.keys(definitions);
    let finished = 0;
    progress("fetching", 0, keys.length, message);
    const loaded = await Promise.all(keys.map(async key => {
      const feed = await loadFeed(definitions[key], previous?.feeds?.[key], { force, now });
      finished += 1;
      progress("fetching", finished, keys.length, message);
      return [key, { ...feed, label: definitions[key].label }];
    }));
    const feeds = Object.fromEntries(loaded);
    const failures = loaded.filter(([, feed]) => feed.status !== "live").map(([key, feed]) => ({ key, label: feed.label, message: feed.error }));
    if (failures.length === keys.length) throw new Error(`No ${storeKey} feed could be reached (${failures[0].message}).`);
    const payload = {
      source: { fetchedAt: new Date(now).toISOString(), feedCount: keys.length, liveCount: keys.length - failures.length, failures },
      feeds, ...summarize(feeds)
    };
    try {
      if (!global.SentinelBrowser?.store) throw new Error("IndexedDB helper is unavailable.");
      await global.SentinelBrowser.store.put(storeKey, payload);
    } catch (error) {
      payload.source.storageWarning = error.message;
    }
    return payload;
  }

  global.SentinelFeeds = { collect, route, number, percentChange };
})(globalThis);
