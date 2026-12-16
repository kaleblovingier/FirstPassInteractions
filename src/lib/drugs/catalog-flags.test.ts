import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCatalogFlagsSource } from "./catalog-flags-source";
import {
  CITE_IDS,
  CLINIC_BEERS_IDS,
  CLINIC_PREG_AVOID_IDS,
  DRUGBANK_IDS,
  MME_IDS,
  PGX_IDS,
  STAHL_IDS,
  TDM_IDS,
} from "./catalog-flags";
import { DRUGS } from "./catalog";
import { CLINIC_BEERS, CLINIC_PREG_AVOID } from "./clinic";
import { hasDrugbank } from "./drugbank";
import { MME_FACTOR } from "./mme";
import { hasPgx } from "./pgx";
import { hasCite } from "./pubmed";
import { hasStahl } from "./stahl";
import { hasTdm } from "./tdm";

test("catalog-flags.ts is up to date with the side tables", () => {
  const path = fileURLToPath(new URL("./catalog-flags.ts", import.meta.url));
  assert.equal(
    readFileSync(path, "utf8"),
    buildCatalogFlagsSource(),
    "stale: run npx tsx scripts/gen-catalog-flags.ts",
  );
});

test("id sets answer exactly as the side-table helpers do for every catalog row", () => {
  for (const { id } of DRUGS) {
    assert.equal(PGX_IDS.has(id), hasPgx(id), `pgx ${id}`);
    assert.equal(STAHL_IDS.has(id), hasStahl(id), `stahl ${id}`);
    assert.equal(DRUGBANK_IDS.has(id), hasDrugbank(id), `drugbank ${id}`);
    assert.equal(CITE_IDS.has(id), hasCite(id), `cite ${id}`);
    assert.equal(TDM_IDS.has(id), hasTdm(id), `tdm ${id}`);
  }
});

test("ordered shelves keep the side tables' order", () => {
  assert.deepEqual([...MME_IDS], Object.keys(MME_FACTOR));
  assert.deepEqual([...CLINIC_BEERS_IDS], CLINIC_BEERS);
  assert.deepEqual([...CLINIC_PREG_AVOID_IDS], CLINIC_PREG_AVOID);
});
