/**
 * Refreshes the bundled snapshots. Each source runs in isolation: when one fails, its last good
 * snapshot is kept and the others still update.
 *
 *   node scripts/update-data.mjs [--strict] [all | openinsider | capitol | committees | rates | economy | internet ...]
 *
 * Exit code 1 means a source needs attention: it failed and its snapshot is older than the limit
 * below. With --strict (used for manual runs) any failure exits 1.
 */
import { spawn } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/collector.mjs";
import { validateDataset } from "./validate-data.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const COLLECTOR_TIMEOUT_MS = 6 * 60 * 1000;
const DAY_HOURS = 24;

export const SOURCES = {
  openinsider: { label: "OpenInsider", script: "scripts/fetch-openinsider.mjs", file: "openinsider.json", maxAgeHours: 3 * DAY_HOURS },
  capitol: { label: "Congressional trades", script: "scripts/fetch-capitol-trades.mjs", file: "capitol-trades.json", maxAgeHours: 3 * DAY_HOURS },
  rates: { label: "Official rates", script: "scripts/fetch-rates.mjs", file: "rates.json", maxAgeHours: 3 * DAY_HOURS },
  economy: { label: "Economy and auctions", script: "scripts/fetch-economy.mjs", file: "economy.json", maxAgeHours: 3 * DAY_HOURS },
  internet: { label: "Internet activity", script: "scripts/fetch-internet.mjs", file: "internet.json", maxAgeHours: 7 * DAY_HOURS },
  // Rosters change rarely, and Wikipedia is reorganised for weeks when a new Congress starts.
  committees: { label: "Committee memberships", script: "scripts/fetch-committee-memberships.mjs", file: "committee-memberships.json", maxAgeHours: 30 * DAY_HOURS }
};

function runCollector(script) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [resolve(ROOT, script)], { cwd: ROOT, stdio: ["ignore", "inherit", "pipe"], windowsHide: true });
    let errorOutput = "";
    let timedOut = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      process.stderr.write(chunk);
      errorOutput = (errorOutput + chunk).slice(-8000);
    });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, COLLECTOR_TIMEOUT_MS);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 0) return resolvePromise();
      const reason = errorOutput.match(/^(?:\w*Error|AssertionError[^:]*): (.+)$/m)?.[1];
      reject(new Error(timedOut ? `Timed out after ${COLLECTOR_TIMEOUT_MS / 60000} minutes.` : reason || `Collector exited with code ${code}.`));
    });
  });
}

/** Run one source and roll its snapshot back if the collector or validation fails. */
export async function updateSource(source, { run = runCollector, dataDirectory = resolve(ROOT, "data"), now = Date.now() } = {}) {
  const path = resolve(dataDirectory, source.file);
  const previous = await readFile(path).catch(() => null);
  const ageOf = saved => saved ? (now - Date.parse(saved.fetchedAt)) / 3600000 : Infinity;
  try {
    await run(source.script);
    const saved = await validateDataset(source.file, dataDirectory);
    const { summary } = saved;
    if (ageOf(saved) > source.maxAgeHours) return { ...source, ok: false, stale: true, ageHours: ageOf(saved), detail: "Part of this source has stopped updating; see the log above." };
    return { ...source, ok: true, stale: false, detail: summary };
  } catch (error) {
    if (previous) await writeFile(path, previous);
    const ageHours = ageOf(await validateDataset(source.file, dataDirectory).catch(() => null));
    return { ...source, ok: false, stale: ageHours > source.maxAgeHours, ageHours, detail: error.message };
  }
}

const singleLine = value => String(value).replace(/\s+/g, " ").trim();

function describeFailure(result) {
  const age = Number.isFinite(result.ageHours) ? `the saved snapshot is ${(result.ageHours / 24).toFixed(1)} days old` : "there is no usable saved snapshot";
  return `${result.label} was not updated; ${age}. ${singleLine(result.detail)}`;
}

async function main(args) {
  const strict = args.includes("--strict");
  const requested = args.filter(argument => argument !== "--strict");
  const names = !requested.length || requested.includes("all") ? Object.keys(SOURCES) : [...new Set(requested)];
  const unknown = names.filter(name => !Object.hasOwn(SOURCES, name));
  if (unknown.length) throw new Error(`Unknown source: ${unknown.join(", ")}. Choose from all, ${Object.keys(SOURCES).join(", ")}.`);

  const results = [];
  for (const name of names) {
    console.log(`\n=== ${SOURCES[name].label} ===`);
    results.push(await updateSource(SOURCES[name]));
  }

  console.log("\n=== Result ===");
  for (const result of results) {
    if (result.ok) {
      console.log(`${result.label}: updated (${result.detail})`);
      continue;
    }
    const message = describeFailure(result);
    const level = strict || result.stale ? "error" : "warning";
    console.log(process.env.GITHUB_ACTIONS ? `::${level} title=${result.label}::${message}` : `${level.toUpperCase()}: ${message}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map(result => `| ${result.label} | ${result.ok ? "Updated" : "Kept previous snapshot"} | ${singleLine(result.ok ? result.detail : describeFailure(result)).replace(/\|/g, "\\|")} |`);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `| Source | Result | Detail |\n| --- | --- | --- |\n${rows.join("\n")}\n`);
  }
  if (results.some(result => !result.ok && (strict || result.stale))) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
