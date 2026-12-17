import test from "node:test";
import assert from "node:assert/strict";
import {
  CANDIDATE_CAP,
  ShapeError,
  buildTargets,
  coverageUrl,
  diff,
  historyUrl,
  normalizeDate,
  parseHistory,
  parseOpenFdaLabel,
  parseSplList,
  sameContent,
  summaryMarkdown,
  syncAll,
  type DailyMedFile,
  type FetchJson,
} from "./dailymed-sync";
import type { DrugIdsFile } from "./drug-ids";
import { DRUG_IDS } from "./drug-ids";

const S1 = "aff45863-ffe1-4d4f-8acf-c7081512a6c0";
const S2 = "7b57509a-3d5d-41d4-8fed-1471e26372a3";
const S3 = "0b9e1a2c-1111-4222-8333-944455556666";

const ids: DrugIdsFile = {
  generated: "2026-12-16",
  sources: [],
  rows: {
    adderall: { setids: [S1], match: { setids: "label-setid" }, checked: "2026-12-16" },
    riociguat: { setids: [S2.toUpperCase()], unii: "RU3FE2Y4XI", match: { setids: "note-setid", unii: "unii-exact" }, checked: "2026-12-16" },
    abacavir: { rxcui: "190521", unii: "WR2TIP26VS", match: { rxcui: "rxnorm-exact", unii: "unii-exact" }, checked: "2026-12-16" },
    newdrug: { rxcui: "2475532", match: { rxcui: "rxnorm-exact" }, checked: "2026-12-16" },
    bpc157: { match: {}, checked: "2026-12-16" },
  },
};

function stub(answers: Record<string, unknown>): { fetchJson: FetchJson; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetchJson: async (url) => {
      urls.push(url);
      for (const [needle, body] of Object.entries(answers)) {
        if (!url.includes(needle)) continue;
        if (body instanceof Error) throw body;
        return body;
      }
      return null;
    },
  };
}

const history = (...rows: Array<[number, string]>) => ({
  metadata: { total_elements: rows.length },
  data: rows.map(([v, d]) => ({ spl_version: v, published_date: d })),
});

test("dates in DailyMed, openFDA and ISO forms all normalize", () => {
  assert.equal(normalizeDate("Mar 06, 2024"), "2024-03-06");
  assert.equal(normalizeDate("Sept 9, 2025"), "2025-09-09");
  assert.equal(normalizeDate("20240306"), "2024-03-06");
  assert.equal(normalizeDate("2024-05-01T00:00:00"), "2024-05-01");
  assert.equal(normalizeDate("yesterday"), null);
  assert.equal(normalizeDate(undefined), null);
});

test("history picks the highest version, whatever the order", () => {
  const h = parseHistory(history([3, "Jan 02, 2023"], [5, "Apr 30, 2026"], [4, "Feb 01, 2025"]));
  assert.deepEqual(h, { latest: { version: 5, published: "2026-04-30" }, versions: 3 });
  assert.equal(parseHistory({ data: [] }), null);
  const nested = parseHistory({ metadata: { total_elements: 2 }, data: { setid: "x", history: [{ spl_version: "9", published_date: "Aug 13, 2026" }, { spl_version: "8", published_date: "Jan 01, 2026" }] } });
  assert.deepEqual(nested, { latest: { version: 9, published: "2026-08-13" }, versions: 2 });
});

test("a changed answer shape throws instead of writing junk", () => {
  assert.throws(() => parseHistory({ rows: [] }), ShapeError);
  assert.throws(() => parseHistory({ data: [{ version: "x" }] }), ShapeError);
  assert.throws(() => parseSplList({ data: [{ setid: "not-a-setid", spl_version: 1, published_date: "Jan 01, 2024" }] }), ShapeError);
});

test("spls list keeps total, setid in lower case and a tidy title", () => {
  const r = parseSplList({
    metadata: { total_elements: "2" },
    data: [{ setid: S3.toUpperCase(), spl_version: "7", published_date: "Dec 01, 2026", title: "FOO  tablet,\n film coated" }],
  });
  assert.equal(r.total, 2);
  assert.deepEqual(r.rows[0], { setid: S3, title: "FOO tablet, film coated", version: 7, published: "2026-12-01" });
});

test("openFDA flag reads boxed_warning presence and lags safely", () => {
  assert.deepEqual(parseOpenFdaLabel({ results: [{ version: "12", effective_time: "20260101", boxed_warning: ["WARNING"] }] }), {
    version: 12,
    effective: "2026-01-01",
    boxedWarning: true,
  });
  assert.equal(parseOpenFdaLabel({ results: [{ version: "12", effective_time: "20260101" }] })?.boxedWarning, false);
  assert.equal(parseOpenFdaLabel(null), null);
});

test("targets: setids are tracked, UNII beats RxCUI for coverage, no-id rows are skipped", () => {
  const t = buildTargets(ids);
  assert.deepEqual([...t.tracked.keys()].sort(), [S2, S1].sort());
  assert.deepEqual(t.tracked.get(S2), ["riociguat"]);
  assert.deepEqual(t.coverage, [
    { id: "abacavir", by: "unii", value: "WR2TIP26VS" },
    { id: "newdrug", by: "rxcui", value: "2475532" },
  ]);
  assert.equal(t.skipped, 1);
  assert.match(coverageUrl("unii", "WR2TIP26VS"), /unii_code=WR2TIP26VS&doctype=34391-3&pagesize=4$/);
  assert.match(historyUrl(S1), new RegExp(`/spls/${S1}/history.json`));
});

test("full sync: versions, openFDA flag, candidates, many, none and a missing setid", async () => {
  const { fetchJson, urls } = stub({
    [`/spls/${S1}/`]: history([38, "Apr 30, 2026"], [37, "Jan 10, 2026"]),
    [`/spls/${S2}/`]: null, // 404 -> missing
    "unii_code=WR2TIP26VS": { metadata: { total_elements: 25 }, data: [] },
    "rxcui=2475532": {
      metadata: { total_elements: 1 },
      data: [{ setid: S3, spl_version: 2, published_date: "Nov 03, 2026", title: "XEGLYZE lotion" }],
    },
  });
  const fda = stub({ [S1]: { results: [{ version: "38", effective_time: "20260430", boxed_warning: ["ABUSE"] }] } });
  const r = await syncAll(buildTargets(ids), fetchJson, { openFda: fda.fetchJson });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.labels[S1], {
    drugs: ["adderall"],
    versions: 2,
    version: 38,
    published: "2026-04-30",
    openfda: { version: 38, effective: "2026-04-30", boxedWarning: true },
  });
  assert.deepEqual(r.labels[S2], { drugs: ["riociguat"], missing: true });
  assert.deepEqual(r.coverage.abacavir, { by: "unii", rx: "many" });
  assert.deepEqual(r.coverage.newdrug, { by: "rxcui", rx: [{ setid: S3, title: "XEGLYZE lotion", version: 2, published: "2026-11-03" }] });
  assert.equal(urls.length, 4);
  // Only assigned labels go to openFDA.
  assert.equal(fda.urls.length, 1);
});

test("a failed lookup keeps the previous value and is reported", async () => {
  const previous: DailyMedFile = {
    generated: "2026-12-16",
    sources: [],
    labels: { [S1]: { drugs: ["adderall"], versions: 2, version: 38, published: "2026-04-30" } },
    coverage: { abacavir: { by: "unii", rx: "many" } },
  };
  const { fetchJson } = stub({ [`/spls/${S1}/`]: new Error("timeout"), "unii_code=": new Error("timeout") });
  const r = await syncAll({ tracked: new Map([[S1, ["adderall"]]]), coverage: [{ id: "abacavir", by: "unii", value: "WR2TIP26VS" }], skipped: 0 }, fetchJson, { previous });
  assert.equal(r.failed.length, 2);
  assert.deepEqual(r.labels[S1], previous.labels[S1]);
  assert.deepEqual(r.coverage.abacavir, previous.coverage.abacavir);
});

test("shape errors are tagged so the script can stop on an API change", async () => {
  const { fetchJson } = stub({ [`/spls/${S1}/`]: { unexpected: true } });
  const r = await syncAll({ tracked: new Map([[S1, ["adderall"]]]), coverage: [], skipped: 0 }, fetchJson);
  assert.match(r.failed[0]!, / shape: /);
});

test("pauses between calls and respects the worker count", async () => {
  const pauses: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetchJson: FetchJson = async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return { metadata: { total_elements: 0 }, data: [] };
  };
  const coverage = Array.from({ length: 9 }, (_, i) => ({ id: `d${i}`, by: "unii" as const, value: "AAAAAAAAAA" }));
  const r = await syncAll({ tracked: new Map(), coverage, skipped: 0 }, fetchJson, {
    workers: 2,
    pauseMs: 300,
    sleep: async (ms) => void pauses.push(ms),
  });
  assert.equal(Object.keys(r.coverage).length, 9);
  assert.equal(pauses.length, 9);
  assert.ok(pauses.every((p) => p === 300));
  assert.ok(peak <= 2);
});

test("--limit visits only the first N and keeps the rest from the previous file", async () => {
  const previous: DailyMedFile = {
    generated: "x",
    sources: [],
    labels: {},
    coverage: { d1: { by: "unii", rx: "many" } },
  };
  const coverage = [0, 1].map((i) => ({ id: `d${i}`, by: "unii" as const, value: "AAAAAAAAAA" }));
  const r = await syncAll({ tracked: new Map(), coverage, skipped: 0 }, async () => ({ metadata: { total_elements: 0 }, data: [] }), {
    previous,
    limit: 1,
  });
  assert.equal(r.attempted, 1);
  assert.deepEqual(r.coverage, { d0: { by: "unii", rx: "none" }, d1: { by: "unii", rx: "many" } });
});

test("diff: version bump, boxed warning flip, missing, coverage change; first run is quiet", () => {
  const prev: DailyMedFile = {
    generated: "2026-12-16",
    sources: [],
    labels: {
      [S1]: { drugs: ["adderall"], versions: 2, version: 38, published: "2026-04-30", openfda: { version: 38, effective: "2026-04-30", boxedWarning: false } },
      [S2]: { drugs: ["riociguat"], versions: 1, version: 32, published: "2026-08-13" },
    },
    coverage: { newdrug: { by: "rxcui", rx: "none" }, abacavir: { by: "unii", rx: "many" } },
  };
  const next = {
    labels: {
      [S1]: { drugs: ["adderall"], versions: 3, version: 39, published: "2026-12-10", openfda: { version: 39, effective: "2026-12-10", boxedWarning: true } },
      [S2]: { drugs: ["riociguat"], missing: true as const },
    },
    coverage: {
      newdrug: { by: "rxcui" as const, rx: [{ setid: S3, title: "X", version: 1, published: "2026-12-01" }] },
      abacavir: { by: "unii" as const, rx: "many" as const },
    },
  };
  const kinds = diff(prev, next).map((c) => c.kind).sort();
  assert.deepEqual(kinds, ["boxed-warning", "coverage", "label-missing", "label-new-version"]);
  assert.deepEqual(diff(undefined, next), []);
  const md = summaryMarkdown(diff(prev, next), { tracked: 2, coverage: 2, skipped: 0, failed: [], date: "2026-12-17", changedFile: true });
  assert.match(md, /Boxed warning added or removed/);
  assert.match(md, /v38 \(2026-04-30\) → v39 \(2026-12-10\)/);
  assert.match(md, /changes no catalog row, grade, quote or interaction rule/);
});

test("sameContent ignores the run date only", () => {
  const a: DailyMedFile = { generated: "2026-12-16", sources: ["s"], labels: {}, coverage: { x: { by: "unii", rx: "none" } } };
  assert.ok(sameContent(a, { ...a, generated: "2026-12-17" } as DailyMedFile));
  assert.ok(!sameContent(a, { ...a, coverage: { x: { by: "unii", rx: "many" } } }));
  assert.ok(!sameContent(undefined, a));
});

test("the real ID map yields a sane target list", () => {
  const t = buildTargets(DRUG_IDS);
  assert.ok(t.tracked.size >= 100, `tracked ${t.tracked.size}`);
  assert.ok(t.coverage.length >= 1000, `coverage ${t.coverage.length}`);
  assert.equal(CANDIDATE_CAP, 3);
});
