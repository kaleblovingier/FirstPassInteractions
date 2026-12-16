import test from "node:test";
import assert from "node:assert/strict";
import { CATALOG_SEARCH_CLAIM, PLANS } from "./plans";
import { DRUGS } from "../drugs/catalog";

test("the Free plan's catalog count matches the catalog", () => {
  const claimed = Number(CATALOG_SEARCH_CLAIM.replace(/[^0-9]/g, ""));
  assert.ok(claimed <= DRUGS.length, `claims ${claimed}+ but the catalog has ${DRUGS.length}`);
  assert.ok(
    DRUGS.length - claimed < 200,
    `catalog has ${DRUGS.length}; raise CATALOG_SEARCH_CLAIM (now ${CATALOG_SEARCH_CLAIM})`,
  );
  const free = PLANS.find((p) => p.id === "free");
  assert.ok(free?.features.some((f) => f.includes(CATALOG_SEARCH_CLAIM)));
});
