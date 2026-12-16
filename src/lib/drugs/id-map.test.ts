import test from "node:test";
import assert from "node:assert/strict";
import { mapRow, reviewCsv, type FetchJson } from "./id-map";
import { DRUG_IDS, RXCUI_PATTERN, SETID_PATTERN, UNII_PATTERN } from "./drug-ids";
import { DRUG_BY_ID } from "./catalog";

const today = "2026-12-16";

function stub(answers: Record<string, unknown>): { fetchJson: FetchJson; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetchJson: async (url) => {
      urls.push(url);
      for (const [needle, body] of Object.entries(answers)) if (url.includes(needle)) return body;
      return null;
    },
  };
}

const warfarin = { id: "warfarin", name: "Warfarin", kind: "drug" as const, note: undefined };

test("one exact RxNorm and UNII answer is accepted", async () => {
  const { fetchJson } = stub({
    "rxcui.json?name=warfarin": { idGroup: { rxnormId: ["11289"] } },
    "unii.json": { results: [{ unii: "5Q7ZVV76EI", substance_name: "WARFARIN" }] },
  });
  const { ids, review } = await mapRow(warfarin, { fetchJson, today });
  assert.equal(ids.rxcui, "11289");
  assert.equal(ids.unii, "5Q7ZVV76EI");
  assert.deepEqual(ids.match, { rxcui: "rxnorm-exact", unii: "unii-exact" });
  assert.deepEqual(review, []);
});

test("several answers or none go to review, never a guess", async () => {
  const { fetchJson } = stub({
    "rxcui.json": { idGroup: { rxnormId: ["1", "2"] } },
    "unii.json": { results: [{ unii: "AAAAAAAAAA", substance_name: "WARFARIN SODIUM" }] },
  });
  const { ids, review } = await mapRow(warfarin, { fetchJson, today });
  assert.equal(ids.rxcui, undefined);
  assert.equal(ids.unii, undefined, "a near name is not an exact match");
  assert.deepEqual(
    review.map((r) => `${r.field}:${r.reason}:${r.candidates}`),
    ["rxcui:more than one exact match:1 2", "unii:no exact match:"],
  );
});

test("herbs, foods and peptides skip RxNorm", async () => {
  const { fetchJson, urls } = stub({});
  await mapRow({ id: "kava", name: "Kava", kind: "herb", note: undefined }, { fetchJson, today });
  assert.ok(!urls.some((u) => u.includes("rxnav")));
});

test("manual values are kept and a failed lookup keeps the old value", async () => {
  const fetchJson: FetchJson = async () => {
    throw new Error("network down");
  };
  const { ids } = await mapRow(warfarin, {
    fetchJson,
    today,
    previous: { rxcui: "11289", unii: "5Q7ZVV76EI", match: { rxcui: "manual", unii: "unii-exact" }, checked: "2026-12-01" },
  });
  assert.equal(ids.rxcui, "11289");
  assert.equal(ids.match.rxcui, "manual");
  assert.equal(ids.unii, "5Q7ZVV76EI");
});

test("label pin setids come first and are lower-cased", async () => {
  const { ids } = await mapRow(warfarin, { today, labelSetids: ["D4C5FEAD-BC4A-FB02-E053-2A95A90AE4FC"] });
  assert.deepEqual(ids.setids, ["d4c5fead-bc4a-fb02-e053-2a95a90ae4fc"]);
  assert.equal(ids.match.setids, "label-setid");
});

test("review CSV quotes cells that need it", () => {
  assert.equal(
    reviewCsv([{ id: "a", name: "A, b", field: "rxcui", reason: "no exact match", candidates: "" }]),
    'id,name,field,reason,candidates\na,"A, b",rxcui,no exact match,\n',
  );
});

test("drug-ids.json holds only catalog rows with well-formed ids", () => {
  for (const [id, row] of Object.entries(DRUG_IDS.rows)) {
    assert.ok(DRUG_BY_ID[id], `${id} is not in the catalog`);
    if (row.rxcui) assert.match(row.rxcui, RXCUI_PATTERN, id);
    if (row.unii) assert.match(row.unii, UNII_PATTERN, id);
    for (const s of row.setids ?? []) assert.match(s, SETID_PATTERN, id);
    for (const f of ["rxcui", "unii", "setids"] as const) {
      assert.equal(Boolean(row[f]), Boolean(row.match[f]), `${id}.${f} needs a match note`);
    }
    assert.match(row.checked, /^\d{4}-\d{2}-\d{2}$/);
  }
});
