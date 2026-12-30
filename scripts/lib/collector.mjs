import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DATA_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 60000;

export const USER_AGENT = "Mozilla/5.0 (compatible; MarketSentinel/1.0; +https://nomsams.github.io/sentinel/)";

export const delay = milliseconds => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));

export function reportProgress(stage, current, total, message) {
  console.log(`SENTINEL_PROGRESS ${JSON.stringify({ stage, current, total, message })}`);
}

export function isMainModule(moduleURL) {
  return Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === moduleURL;
}

/** Write through a temporary file so a crash can never leave a half-written snapshot. */
export async function saveDataset(fileName, payload, { compact = false } = {}) {
  const outputPath = resolve(DATA_DIRECTORY, fileName);
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  await mkdir(DATA_DIRECTORY, { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(payload, null, compact ? 0 : 2)}\n`, "utf8");
    await rename(temporaryPath, outputPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
  return outputPath;
}

export function readDataset(fileName) {
  return readFile(resolve(DATA_DIRECTORY, fileName), "utf8").then(JSON.parse).catch(() => null);
}

/** Run tasks with a limit on how many are active; resolves like Promise.allSettled. */
export async function settleAll(tasks, concurrency = 4) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      try { results[index] = { status: "fulfilled", value: await tasks[index]() }; }
      catch (reason) { results[index] = { status: "rejected", reason }; }
    }
  }));
  return results;
}

/**
 * Load independent feeds. A failed feed keeps its previous copy, including the time that copy was
 * fetched; one that has never worked is left out and listed in `missing`.
 */
export async function collectFeeds(loaders, previousFeeds = {}, { now = new Date(), concurrency = 4 } = {}) {
  const names = Object.keys(loaders);
  const results = await settleAll(names.map(name => () => loaders[name](now, previousFeeds?.[name])), concurrency);
  const feeds = {};
  const missing = [];
  results.forEach((result, index) => {
    const name = names[index];
    if (result.status === "fulfilled") {
      feeds[name] = { fetchedAt: now.toISOString(), ...result.value };
      return;
    }
    const previous = previousFeeds?.[name];
    const message = `${name} failed; ${previous ? `keeping its copy from ${previous.fetchedAt}` : "it has no saved copy"}. ${result.reason.message}`.replace(/\s+/g, " ");
    console.log(process.env.GITHUB_ACTIONS ? `::warning title=${name}::${message}` : `WARNING: ${message}`);
    if (previous) feeds[name] = previous;
    else missing.push(name);
  });
  const failed = results.filter(result => result.status === "rejected");
  if (failed.length === names.length) throw new Error(`Every feed failed. ${failed[0].reason.message}`);
  return { feeds, missing };
}

/** Throw this from a `parse` callback when the response is a temporary condition worth retrying. */
export class RetryableError extends Error {}

function retryAfterMs(response) {
  const header = response.headers.get("retry-after");
  if (!header) return 0;
  const seconds = Number(header);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}

/**
 * Fetch and parse a response, retrying timeouts, network errors, rate limits, and server errors.
 * Other HTTP errors (403, 404, ...) fail immediately because repeating the request cannot help.
 */
export async function fetchWithRetry(url, {
  label = new URL(url).hostname,
  headers = {},
  parse = response => response.text(),
  attempts = 4,
  timeoutMs = 30000,
  baseDelayMs = 2000
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let failure;
    let waitMs = baseDelayMs * 2 ** (attempt - 1);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, ...headers },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return await parse(response);
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      failure = new Error(`${label} returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`);
      if (!RETRYABLE_STATUSES.has(response.status)) failure.permanent = true;
      waitMs = Math.max(waitMs, retryAfterMs(response));
    } catch (error) {
      // fetch reports network trouble as TypeError, timeouts as TimeoutError, and truncated JSON as SyntaxError.
      const temporary = error instanceof RetryableError || ["TypeError", "TimeoutError", "AbortError", "SyntaxError"].includes(error.name);
      if (!temporary) throw error;
      const cause = error.cause?.code || error.cause?.message;
      failure = new Error(`${label} request failed: ${error.message}${cause ? ` (${cause})` : ""}`, { cause: error });
    }
    if (failure.permanent || attempt >= attempts) throw failure;
    waitMs = Math.min(waitMs, MAX_RETRY_DELAY_MS);
    console.warn(`${failure.message} Retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/${attempts}).`);
    await delay(waitMs);
  }
}
