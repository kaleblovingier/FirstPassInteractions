/**
 * Writes src/lib/drugs/catalog-flags.ts: the id lists that catalog.ts needs for its
 * search shelves ("tdm", "pgx", "beers", "mme"...). catalog.ts used to import the
 * whole side tables (tdm, pgx, stahl, pubmed, drugbank, clinic, mme) just to ask
 * "is this id in there?", which put ~200 KB of tables into the catalog chunk every
 * desk visit loads. The ids alone are a few KB.
 *
 *   npx tsx scripts/gen-catalog-flags.ts          # rewrite the file
 *   npx tsx scripts/gen-catalog-flags.ts --check  # fail if it is stale
 *
 * src/lib/drugs/catalog-flags.test.ts also fails when the file is stale, so CI
 * catches a side-table edit that forgot to regenerate.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCatalogFlagsSource } from "../src/lib/drugs/catalog-flags-source";

const target = fileURLToPath(new URL("../src/lib/drugs/catalog-flags.ts", import.meta.url));
const next = buildCatalogFlagsSource();
if (process.argv.includes("--check")) {
  const current = readFileSync(target, "utf8");
  if (current !== next) {
    console.error("src/lib/drugs/catalog-flags.ts is stale. Run: npx tsx scripts/gen-catalog-flags.ts");
    process.exit(1);
  }
  console.log("catalog-flags.ts is up to date");
} else {
  writeFileSync(target, next);
  console.log(`wrote ${target}`);
}
