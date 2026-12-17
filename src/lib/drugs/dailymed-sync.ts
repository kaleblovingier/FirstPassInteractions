/**
 * Nightly DailyMed sync: the matching and diff rules for scripts/dailymed-sync.ts,
 * kept apart so tests can run them with a stub fetch.
 *
 * Input is the drug ID map (reference/drug-ids.json). Output is a side table,
 * reference/dailymed-labels.json, with two parts:
 *
 *   labels    one entry per DailyMed setid the ID map already assigns to a drug:
 *             current SPL version, publish date, number of versions, and (from
 *             openFDA, when it answers) whether the label carries a boxed warning.
 *   coverage  one entry per drug that has a UNII or RxCUI but no assigned setid:
 *             how many human prescription labels DailyMed lists for it. When there
 *             are 3 or fewer, they are listed so a person can pick one into the ID
 *             map by hand. Larger counts are stored as "many" so new generic
 *             labels do not churn the file every night.
 *
 * Nothing here touches catalog rows, grades, quotes or interaction rules. A
 * changed label is a review item, never an automatic edit. No date that changes
 * every night is stored per row, so a night with no label changes is no diff.
 */
import type { DrugIds, DrugIdsFile } from "./drug-ids";
import { RXCUI_PATTERN, SETID_PATTERN, UNII_PATTERN } from "./drug-ids";

export type FetchJson = (url: string) => Promise<unknown>;

export const DAILYMED = "https://dailymed.nlm.nih.gov/dailymed/services/v2";
export const OPENFDA_LABEL = "https://api.fda.gov/drug/label.json";
/** LOINC document type for a human prescription drug label. */
export const RX_DOCTYPE = "34391-3";
/** At or below this many Rx labels, coverage lists them; above it, "many". */
export const CANDIDATE_CAP = 3;

export interface LabelVersion {
  version: number;
  /** YYYY-MM-DD */
  published: string;
}

export interface TrackedLabel extends LabelVersion {
  /** Catalog ids whose ID-map row assigns this setid. */
  drugs: string[];
  /** Number of SPL versions DailyMed keeps for this setid. */
  versions: number;
  /** openFDA's copy, when it answered. openFDA refreshes weekly, so it can lag DailyMed. */
  openfda?: { version: number; effective: string; boxedWarning: boolean };
}

export interface MissingLabel {
  drugs: string[];
  /** DailyMed answered but had no such setid (withdrawn, archived or a typo). */
  missing: true;
}

export interface Candidate extends LabelVersion {
  setid: string;
  title: string;
}

export interface CoverageRow {
  /** Which ID the lookup used. */
  by: "unii" | "rxcui";
  rx: "none" | "many" | Candidate[];
}

export interface DailyMedFile {
  /** YYYY-MM-DD of the last run that changed this file. */
  generated: string;
  sources: string[];
  labels: Record<string, TrackedLabel | MissingLabel>;
  coverage: Record<string, CoverageRow>;
}

export const SOURCES = [
  "DailyMed SPL web services v2 (dailymed.nlm.nih.gov), U.S. National Library of Medicine. NLM does not endorse this product.",
  "openFDA drug label endpoint (open.fda.gov), CC0. Used only for the boxed-warning flag.",
];

// ---------------------------------------------------------------- parsing

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** DailyMed writes "Mar 06, 2024"; openFDA writes "20240306"; some answers are ISO. */
export function normalizeDate(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(s);
  if (m && MONTHS[m[1]!.toLowerCase()]) return `${m[3]}-${MONTHS[m[1]!.toLowerCase()]}-${m[2]!.padStart(2, "0")}`;
  return null;
}

function toInt(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Thrown when an answer does not have the shape we expect, so a format change fails loudly. */
export class ShapeError extends Error {}

/** `/spls.json` list: total count and the rows on this page. */
export function parseSplList(json: unknown): { total: number; rows: Candidate[] } {
  const j = json as { metadata?: { total_elements?: unknown }; data?: unknown } | null;
  if (!j || typeof j !== "object" || !Array.isArray(j.data)) throw new ShapeError(`spls.json: no data array in ${JSON.stringify(json).slice(0, 300)}`);
  const rows: Candidate[] = [];
  for (const r of j.data as Array<Record<string, unknown>>) {
    const setid = typeof r.setid === "string" ? r.setid.toLowerCase() : "";
    const version = toInt(r.spl_version);
    const published = normalizeDate(r.published_date);
    if (!SETID_PATTERN.test(setid) || version === null || !published) throw new ShapeError(`spls.json: bad row ${JSON.stringify(r).slice(0, 200)}`);
    rows.push({ setid, title: typeof r.title === "string" ? r.title.trim().replace(/\s+/g, " ") : "", version, published });
  }
  const total = toInt(j.metadata?.total_elements) ?? rows.length;
  return { total, rows };
}

/** `/spls/{setid}/history.json`: newest version, its date, and how many versions exist. */
export function parseHistory(json: unknown): { latest: LabelVersion; versions: number } | null {
  const j = json as { metadata?: { total_elements?: unknown }; data?: unknown } | null;
  // Seen both as `data: [...]` and as `data: { history: [...] }`.
  const d = j && typeof j === "object" ? j.data : undefined;
  const list = Array.isArray(d) ? d : Array.isArray((d as { history?: unknown } | undefined)?.history) ? (d as { history: unknown[] }).history : null;
  if (!list) throw new ShapeError(`history.json: no version list in ${JSON.stringify(json).slice(0, 300)}`);
  let latest: LabelVersion | null = null;
  for (const r of list as Array<Record<string, unknown>>) {
    const version = toInt(r.spl_version);
    const published = normalizeDate(r.published_date);
    if (version === null || !published) throw new ShapeError(`history.json: bad row ${JSON.stringify(r).slice(0, 200)}`);
    if (!latest || version > latest.version) latest = { version, published };
  }
  if (!latest) return null;
  return { latest, versions: Math.max(toInt(j!.metadata?.total_elements) ?? 0, list.length) };
}

/** openFDA label search by set_id: version, effective date, boxed warning present. */
export function parseOpenFdaLabel(json: unknown): TrackedLabel["openfda"] | null {
  const results = (json as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || !results.length) return null;
  const r = results[0] as Record<string, unknown>;
  const version = toInt(r.version);
  const effective = normalizeDate(r.effective_time);
  if (version === null || !effective) return null;
  const bw = r.boxed_warning;
  return { version, effective, boxedWarning: Array.isArray(bw) ? bw.length > 0 : Boolean(bw) };
}

// ---------------------------------------------------------------- targets

export interface Targets {
  /** setid -> catalog ids that cite it */
  tracked: Map<string, string[]>;
  /** drugs with a UNII or RxCUI and no setid */
  coverage: Array<{ id: string; by: "unii" | "rxcui"; value: string }>;
  /** drugs with no usable ID at all (counted in the summary only) */
  skipped: number;
}

export function buildTargets(ids: DrugIdsFile): Targets {
  const tracked = new Map<string, string[]>();
  const coverage: Targets["coverage"] = [];
  let skipped = 0;
  for (const id of Object.keys(ids.rows).sort()) {
    const row: DrugIds = ids.rows[id]!;
    const setids = (row.setids ?? []).map((s) => s.toLowerCase()).filter((s) => SETID_PATTERN.test(s));
    if (setids.length) {
      for (const s of setids) {
        const list = tracked.get(s) ?? [];
        if (!list.includes(id)) list.push(id);
        tracked.set(s, list);
      }
    } else if (row.unii && UNII_PATTERN.test(row.unii)) {
      coverage.push({ id, by: "unii", value: row.unii });
    } else if (row.rxcui && RXCUI_PATTERN.test(row.rxcui)) {
      coverage.push({ id, by: "rxcui", value: row.rxcui });
    } else {
      skipped++;
    }
  }
  return { tracked, coverage, skipped };
}

// ---------------------------------------------------------------- lookups

export function historyUrl(setid: string) {
  return `${DAILYMED}/spls/${encodeURIComponent(setid)}/history.json?pagesize=100`;
}

export function coverageUrl(by: "unii" | "rxcui", value: string) {
  const param = by === "unii" ? "unii_code" : "rxcui";
  return `${DAILYMED}/spls.json?${param}=${encodeURIComponent(value)}&doctype=${RX_DOCTYPE}&pagesize=${CANDIDATE_CAP + 1}`;
}

export function openFdaUrl(setid: string, apiKey = "") {
  const key = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : "";
  return `${OPENFDA_LABEL}?search=${encodeURIComponent(`set_id:"${setid}"`)}&limit=1${key}`;
}

export async function syncTracked(
  setid: string,
  drugs: string[],
  fetchJson: FetchJson,
  opts: { openFda?: FetchJson; apiKey?: string; previous?: TrackedLabel | MissingLabel },
): Promise<TrackedLabel | MissingLabel> {
  const json = await fetchJson(historyUrl(setid));
  // fetchJson returns null for 404: DailyMed has no such setid.
  if (json === null) return { drugs, missing: true };
  const h = parseHistory(json);
  if (!h) return { drugs, missing: true };
  const out: TrackedLabel = { drugs, versions: h.versions, ...h.latest };
  const prevFda = opts.previous && !("missing" in opts.previous) ? opts.previous.openfda : undefined;
  if (opts.openFda) {
    try {
      const fda = parseOpenFdaLabel(await opts.openFda(openFdaUrl(setid, opts.apiKey)));
      if (fda) out.openfda = fda;
      else if (prevFda) out.openfda = prevFda;
    } catch {
      // openFDA is a side flag; a failed call keeps what we had.
      if (prevFda) out.openfda = prevFda;
    }
  } else if (prevFda) {
    out.openfda = prevFda;
  }
  return out;
}

export async function syncCoverage(by: "unii" | "rxcui", value: string, fetchJson: FetchJson): Promise<CoverageRow> {
  const json = await fetchJson(coverageUrl(by, value));
  if (json === null) return { by, rx: "none" };
  const { total, rows } = parseSplList(json);
  if (total === 0) return { by, rx: "none" };
  if (total > CANDIDATE_CAP) return { by, rx: "many" };
  return { by, rx: [...rows].sort((a, b) => a.setid.localeCompare(b.setid)) };
}

/**
 * Run every lookup with `workers` in parallel and `pauseMs` between one worker's
 * calls. A lookup that throws keeps the previous value and is counted as failed.
 */
export async function syncAll(
  targets: Targets,
  fetchJson: FetchJson,
  opts: {
    previous?: DailyMedFile;
    openFda?: FetchJson;
    apiKey?: string;
    workers?: number;
    pauseMs?: number;
    sleep?: (ms: number) => Promise<void>;
    limit?: number;
    log?: (s: string) => void;
  } = {},
): Promise<{ labels: DailyMedFile["labels"]; coverage: DailyMedFile["coverage"]; failed: string[]; attempted: number }> {
  const prev = opts.previous;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const labels: DailyMedFile["labels"] = {};
  const coverage: DailyMedFile["coverage"] = {};
  const failed: string[] = [];

  type Job = () => Promise<void>;
  const jobs: Job[] = [];
  for (const [setid, drugs] of [...targets.tracked].sort(([a], [b]) => a.localeCompare(b))) {
    jobs.push(async () => {
      try {
        labels[setid] = await syncTracked(setid, drugs, fetchJson, {
          openFda: opts.openFda,
          apiKey: opts.apiKey,
          previous: prev?.labels[setid],
        });
      } catch (e) {
        failed.push(`label ${setid}:${e instanceof ShapeError ? " shape:" : ""} ${(e as Error).message}`);
        const old = prev?.labels[setid];
        if (old) labels[setid] = { ...old, drugs };
      }
    });
  }
  for (const c of targets.coverage) {
    jobs.push(async () => {
      try {
        coverage[c.id] = await syncCoverage(c.by, c.value, fetchJson);
      } catch (e) {
        failed.push(`coverage ${c.id}:${e instanceof ShapeError ? " shape:" : ""} ${(e as Error).message}`);
        const old = prev?.coverage[c.id];
        if (old) coverage[c.id] = old;
      }
    });
  }
  const queue = opts.limit ? jobs.slice(0, opts.limit) : jobs;
  const attempted = queue.length;
  let done = 0;
  async function worker() {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      await job();
      done++;
      if (done % 200 === 0) opts.log?.(`${done}/${attempted}`);
      if (opts.pauseMs) await sleep(opts.pauseMs);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.workers ?? 2) }, worker));
  // With --limit, rows we did not visit keep their previous value.
  if (opts.limit && prev) {
    for (const [k, v] of Object.entries(prev.labels)) if (targets.tracked.has(k) && !(k in labels)) labels[k] = v;
    const cov = new Set(targets.coverage.map((c) => c.id));
    for (const [k, v] of Object.entries(prev.coverage)) if (cov.has(k) && !(k in coverage)) coverage[k] = v;
  }
  return { labels: sortKeys(labels), coverage: sortKeys(coverage), failed, attempted };
}

function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]!]));
}

// ---------------------------------------------------------------- diff

export type Change =
  | { kind: "label-new-version"; setid: string; drugs: string[]; from: LabelVersion; to: LabelVersion }
  | { kind: "label-missing"; setid: string; drugs: string[] }
  | { kind: "label-back"; setid: string; drugs: string[] }
  | { kind: "boxed-warning"; setid: string; drugs: string[]; now: boolean }
  | { kind: "label-added"; setid: string; drugs: string[] }
  | { kind: "coverage"; id: string; from: string; to: string };

function covSummary(c: CoverageRow | undefined): string {
  if (!c) return "not checked";
  if (typeof c.rx === "string") return c.rx === "none" ? "no Rx label" : `more than ${CANDIDATE_CAP} Rx labels`;
  return c.rx.map((r) => `${r.setid} v${r.version}`).join(", ") || "no Rx label";
}

export function diff(prev: DailyMedFile | undefined, next: Pick<DailyMedFile, "labels" | "coverage">): Change[] {
  const out: Change[] = [];
  for (const [setid, n] of Object.entries(next.labels)) {
    const p = prev?.labels[setid];
    if (!p) {
      // On the very first run every label is new; that is not news.
      if (prev) out.push({ kind: "label-added", setid, drugs: n.drugs });
      continue;
    }
    const pm = "missing" in p;
    const nm = "missing" in n;
    if (nm && !pm) out.push({ kind: "label-missing", setid, drugs: n.drugs });
    else if (!nm && pm) out.push({ kind: "label-back", setid, drugs: n.drugs });
    else if (!nm && !pm) {
      if (n.version !== p.version)
        out.push({
          kind: "label-new-version",
          setid,
          drugs: n.drugs,
          from: { version: p.version, published: p.published },
          to: { version: n.version, published: n.published },
        });
      if (n.openfda && p.openfda && n.openfda.boxedWarning !== p.openfda.boxedWarning)
        out.push({ kind: "boxed-warning", setid, drugs: n.drugs, now: n.openfda.boxedWarning });
    }
  }
  for (const [id, n] of Object.entries(next.coverage)) {
    const p = prev?.coverage[id];
    if (!p) continue; // first sighting is not a change worth a review line
    const a = covSummary(p);
    const b = covSummary(n);
    if (a !== b) out.push({ kind: "coverage", id, from: a, to: b });
  }
  return out;
}

/** Content without the run date, for "did anything change" checks. */
export function sameContent(a: DailyMedFile | undefined, b: Pick<DailyMedFile, "labels" | "coverage" | "sources">): boolean {
  if (!a) return false;
  return JSON.stringify([a.sources, a.labels, a.coverage]) === JSON.stringify([b.sources, b.labels, b.coverage]);
}

const dm = (setid: string) => `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${setid}`;

/** Markdown for the PR body and the job summary. */
export function summaryMarkdown(
  changes: Change[],
  stats: { tracked: number; coverage: number; skipped: number; failed: string[]; date: string; changedFile: boolean },
): string {
  const lines: string[] = [];
  lines.push(`## DailyMed sync, ${stats.date}`, "");
  lines.push(
    `Checked ${stats.tracked} assigned labels and ${stats.coverage} drugs without one. ` +
      `${stats.skipped} drugs have no RxCUI or UNII yet and were skipped. ` +
      `${stats.failed.length} lookups failed and kept their old value.`,
    "",
  );
  if (!stats.changedFile) lines.push("No label changed since the last sync.", "");
  const group = (title: string, items: string[]) => {
    if (!items.length) return;
    lines.push(`### ${title} (${items.length})`, "", ...items.slice(0, 200));
    if (items.length > 200) lines.push(`- …and ${items.length - 200} more (see the JSON diff)`);
    lines.push("");
  };
  const d = (ids: string[]) => ids.map((i) => `\`${i}\``).join(", ");
  group(
    "Boxed warning added or removed (review first)",
    changes.filter((c) => c.kind === "boxed-warning").map((c) =>
      c.kind === "boxed-warning" ? `- ${d(c.drugs)}: boxed warning ${c.now ? "now present" : "no longer present"} on [${c.setid}](${dm(c.setid)}) (openFDA)` : "",
    ),
  );
  group(
    "Assigned label no longer on DailyMed",
    changes.filter((c) => c.kind === "label-missing").map((c) => (c.kind === "label-missing" ? `- ${d(c.drugs)}: ${c.setid}` : "")),
  );
  group(
    "Assigned label has a new version (re-run the label drift check)",
    changes.filter((c) => c.kind === "label-new-version").map((c) =>
      c.kind === "label-new-version"
        ? `- ${d(c.drugs)}: [${c.setid}](${dm(c.setid)}) v${c.from.version} (${c.from.published}) → v${c.to.version} (${c.to.published})`
        : "",
    ),
  );
  group(
    "Label back on DailyMed",
    changes.filter((c) => c.kind === "label-back").map((c) => (c.kind === "label-back" ? `- ${d(c.drugs)}: ${c.setid}` : "")),
  );
  group(
    "Newly tracked labels",
    changes.filter((c) => c.kind === "label-added").map((c) => (c.kind === "label-added" ? `- ${d(c.drugs)}: ${c.setid}` : "")),
  );
  group(
    "Rx label coverage changed (drugs with no assigned label)",
    changes.filter((c) => c.kind === "coverage").map((c) => (c.kind === "coverage" ? `- \`${c.id}\`: ${c.from} → ${c.to}` : "")),
  );
  if (stats.failed.length) {
    lines.push("<details><summary>Failed lookups</summary>", "", ...stats.failed.slice(0, 50).map((f) => `- ${f}`), "", "</details>", "");
  }
  lines.push(
    "This PR only updates `src/lib/drugs/reference/dailymed-labels.json`. It changes no catalog row, grade, quote or interaction rule. " +
      "A new label version is a cue to re-run `scripts/label-drift-check.ts` and review, not an automatic edit.",
  );
  return lines.join("\n") + "\n";
}
