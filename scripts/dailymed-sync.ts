/**
 * Nightly DailyMed sync. Reads the drug ID map, asks DailyMed (and openFDA, for the
 * boxed-warning flag) about every assigned label and every drug without one, and
 * rewrites src/lib/drugs/reference/dailymed-labels.json only when something changed.
 *
 *   npx tsx scripts/dailymed-sync.ts                       # full run (needs internet)
 *   npx tsx scripts/dailymed-sync.ts --limit 40            # first 40 lookups only (smoke test)
 *   npx tsx scripts/dailymed-sync.ts --summary out.md      # also write the change summary
 *
 * Rules live in src/lib/drugs/dailymed-sync.ts. Exit codes: 0 ok, 2 too many lookups
 * failed (file left alone), 3 an answer had an unexpected shape (file left alone).
 * openFDA is asked only about assigned labels (about 150 calls), well under its
 * keyless 1,000-a-day limit; OPENFDA_API_KEY is used when the secret is set.
 *
 * Politeness: 2 workers, 300 ms pause after each call, retries with backoff on 429
 * and 5xx, and a plain User-Agent that names the tool and nothing else.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DrugIdsFile } from "../src/lib/drugs/drug-ids";
import {
  SOURCES,
  buildTargets,
  diff,
  sameContent,
  summaryMarkdown,
  syncAll,
  type DailyMedFile,
  type FetchJson,
} from "../src/lib/drugs/dailymed-sync";

const IDS = fileURLToPath(new URL("../src/lib/drugs/reference/drug-ids.json", import.meta.url));
const OUT = fileURLToPath(new URL("../src/lib/drugs/reference/dailymed-labels.json", import.meta.url));
const UA = "FirstPass-DailyMed-Sync/1.0";
const MAX_FAIL_SHARE = 0.1;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const limit = arg("--limit") ? Number(arg("--limit")) : undefined;
const summaryPath = arg("--summary");
const today = new Date().toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const fetchJson: FetchJson = async (url) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (res.status === 404) return null;
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** attempt;
      await sleep(Math.min(wait, 30_000));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${url.replace(/api_key=[^&]+/, "api_key=…")}`);
    return res.json();
  }
  throw new Error(`gave up after retries: ${url.replace(/api_key=[^&]+/, "api_key=…")}`);
};

const ids = JSON.parse(readFileSync(IDS, "utf8")) as DrugIdsFile;
function readPrevious(): DailyMedFile | undefined {
  try {
    return JSON.parse(readFileSync(OUT, "utf8")) as DailyMedFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; // first run
    throw e;
  }
}
const previous = readPrevious();
const targets = buildTargets(ids);
console.log(`${targets.tracked.size} assigned labels, ${targets.coverage.length} drugs without one, ${targets.skipped} with no id`);

const result = await syncAll(targets, fetchJson, {
  previous,
  openFda: fetchJson,
  apiKey: process.env.OPENFDA_API_KEY ?? "",
  workers: 2,
  pauseMs: 300,
  limit,
  log: (s) => console.log(s),
});
const shapeErrors = result.failed.filter((f) => f.includes(" shape: ")).length;

const next: DailyMedFile = { generated: today, sources: SOURCES, labels: result.labels, coverage: result.coverage };
const changes = diff(previous, next);
const unchanged = sameContent(previous, next);

console.log(`${result.attempted} lookups, ${result.failed.length} failed, ${changes.length} changes`);
for (const f of result.failed.slice(0, 20)) console.log(`  failed: ${f}`);

if (shapeErrors > 0 && shapeErrors >= Math.max(3, result.attempted * 0.02)) {
  console.error(`${shapeErrors} answers had an unexpected shape. The API may have changed; leaving the file alone.`);
  process.exit(3);
}
if (result.attempted && result.failed.length / result.attempted > MAX_FAIL_SHARE) {
  console.error(`More than ${MAX_FAIL_SHARE * 100}% of lookups failed; leaving the file alone.`);
  process.exit(2);
}

if (!unchanged) writeFileSync(OUT, JSON.stringify(next, null, 1) + "\n");
const md = summaryMarkdown(changes, {
  tracked: targets.tracked.size,
  coverage: targets.coverage.length,
  skipped: targets.skipped,
  failed: result.failed,
  date: today,
  changedFile: !unchanged,
});
if (summaryPath) writeFileSync(summaryPath, md);
console.log(unchanged ? "No change; file left as it was." : `Wrote ${OUT}`);
