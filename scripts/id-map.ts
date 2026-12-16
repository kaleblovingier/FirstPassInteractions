/**
 * Fills src/lib/drugs/reference/drug-ids.json with standard identifiers for every
 * catalog row, and writes drug-ids-review.csv for the rows a person has to settle.
 *
 *   npx tsx scripts/id-map.ts            # RxNorm + openFDA UNII lookups (needs internet)
 *   npx tsx scripts/id-map.ts --offline  # only setids already cited in catalog notes
 *
 * Rules (src/lib/drugs/id-map.ts): exact name match with exactly one answer, or it
 * goes to review. Rows marked "manual" are never changed. A failed lookup keeps the
 * old value. Set OPENFDA_API_KEY to lift openFDA's 1,000-a-day keyless limit.
 * RxNav asks for at most 20 requests a second; this runs 4 at a time with a pause.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DRUGS } from "../src/lib/drugs/catalog";
import type { DrugIds, DrugIdsFile } from "../src/lib/drugs/drug-ids";
import { LABEL_CONTRAINDICATIONS } from "../src/lib/drugs/label-contraindications";
import { SETID_PATTERN } from "../src/lib/drugs/drug-ids";
import { hasAnyId, mapRow, reviewCsv, type FetchJson, type ReviewLine } from "../src/lib/drugs/id-map";

const JSON_PATH = fileURLToPath(new URL("../src/lib/drugs/reference/drug-ids.json", import.meta.url));
const CSV_PATH = fileURLToPath(new URL("../src/lib/drugs/reference/drug-ids-review.csv", import.meta.url));
const offline = process.argv.includes("--offline");
const today = new Date().toISOString().slice(0, 10);
const UA = "FirstPass/1.0 (id-map build script)";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fetchJson: FetchJson = async (url) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA } });
    if (res.status === 404) return null; // openFDA answers 404 for "no matches"
    if (res.status === 429 || res.status >= 500) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return res.json();
  }
  throw new Error(`gave up after retries: ${url}`);
};

// Each label pin cites its own drug's DailyMed label, so its setid belongs to labelDrugId.
const labelSetids = new Map<string, string[]>();
for (const pin of LABEL_CONTRAINDICATIONS) {
  const setid = new URL(pin.url).searchParams.get("setid")?.toLowerCase();
  if (!setid || !SETID_PATTERN.test(setid)) continue;
  const list = labelSetids.get(pin.labelDrugId) ?? [];
  if (!list.includes(setid)) list.push(setid);
  labelSetids.set(pin.labelDrugId, list);
}

const existing = JSON.parse(readFileSync(JSON_PATH, "utf8")) as DrugIdsFile;
const rows: Record<string, DrugIds> = {};
const review: ReviewLine[] = [];
const queue = [...DRUGS];
let done = 0;

async function worker() {
  for (;;) {
    const drug = queue.shift();
    if (!drug) return;
    const result = await mapRow(drug, {
      fetchJson: offline ? undefined : fetchJson,
      previous: existing.rows[drug.id],
      today,
      labelSetids: labelSetids.get(drug.id),
      apiKey: process.env.OPENFDA_API_KEY ?? "",
    });
    if (hasAnyId(result.ids)) rows[drug.id] = result.ids;
    review.push(...result.review);
    done++;
    if (done % 100 === 0) console.log(`${done}/${DRUGS.length}`);
    if (!offline) await sleep(250);
  }
}

await Promise.all(Array.from({ length: offline ? 1 : 4 }, worker));

const sorted = Object.fromEntries(Object.keys(rows).sort().map((k) => [k, rows[k]!]));
const out: DrugIdsFile = {
  generated: today,
  sources: [
    "RxNorm via RxNav (lhncbc.nlm.nih.gov/RxNav). This product uses publicly available data from the U.S. National Library of Medicine (NLM).",
    "UNII via openFDA (open.fda.gov), CC0.",
    "DailyMed setids already cited in label contraindication pins and catalog notes.",
  ],
  rows: sorted,
};
writeFileSync(JSON_PATH, JSON.stringify(out, null, 1) + "\n");
review.sort((a, b) => a.id.localeCompare(b.id) || a.field.localeCompare(b.field));
writeFileSync(CSV_PATH, reviewCsv(review));
const count = (f: "rxcui" | "unii" | "setids") => Object.values(sorted).filter((r) => r[f]).length;
console.log(
  `${DRUGS.length} rows: rxcui ${count("rxcui")}, unii ${count("unii")}, setids ${count("setids")}; ${review.length} review lines${offline ? " (offline: setids only)" : ""}`,
);
