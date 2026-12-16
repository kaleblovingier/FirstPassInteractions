/**
 * Matching rules for scripts/id-map.ts, kept apart so tests can run them with a
 * stub fetch. A value is accepted only on an exact, single answer; everything
 * else becomes a review line. No fuzzy matching: a wrong RxCUI would join a row
 * to another drug's label.
 */
import type { Drug } from "./types";
import type { DrugIds } from "./drug-ids";
import { RXCUI_PATTERN, SETID_PATTERN, UNII_PATTERN } from "./drug-ids";
import { setidsInText } from "./label-identity";

export type FetchJson = (url: string) => Promise<unknown>;

export interface ReviewLine {
  id: string;
  name: string;
  field: "rxcui" | "unii";
  reason: string;
  candidates: string;
}

/** True when the row holds at least one identifier worth writing to the file. */
export function hasAnyId(ids: DrugIds): boolean {
  return Boolean(ids.rxcui || ids.unii || ids.setids?.length);
}

export interface RowResult {
  ids: DrugIds;
  review: ReviewLine[];
}

function norm(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Names to try, most specific first: the display name, then the slug as words. */
export function lookupNames(drug: Pick<Drug, "id" | "name">): string[] {
  const out = [drug.name, drug.id.replace(/-/g, " ")].map((s) => s.trim()).filter(Boolean);
  return [...new Set(out.map(norm))];
}

/** RxNorm exact name lookup (search=0). Returns the ids RxNav gave, possibly none. */
export async function rxcuiCandidates(name: string, fetchJson: FetchJson): Promise<string[]> {
  const url = `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(name)}&search=0`;
  const json = (await fetchJson(url)) as { idGroup?: { rxnormId?: unknown } } | null;
  const ids = json?.idGroup?.rxnormId;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && RXCUI_PATTERN.test(x)) : [];
}

/** openFDA UNII records whose substance name equals `name` exactly, ignoring case. */
export async function uniiCandidates(name: string, fetchJson: FetchJson, apiKey = ""): Promise<string[]> {
  const q = encodeURIComponent(`substance_name:"${name.replace(/"/g, "")}"`);
  const key = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : "";
  const url = `https://api.fda.gov/other/unii.json?search=${q}&limit=10${key}`;
  const json = (await fetchJson(url)) as { results?: Array<{ unii?: unknown; substance_name?: unknown }> } | null;
  const out = new Set<string>();
  for (const r of json?.results ?? []) {
    if (typeof r.unii !== "string" || !UNII_PATTERN.test(r.unii)) continue;
    if (typeof r.substance_name !== "string" || norm(r.substance_name) !== norm(name)) continue;
    out.add(r.unii);
  }
  return [...out];
}

/**
 * Map one catalog row. `previous` is what the file already holds: manual values
 * win, and a lookup that fails (network) keeps the old value rather than erasing it.
 */
export async function mapRow(
  drug: Pick<Drug, "id" | "name" | "kind" | "note">,
  opts: { fetchJson?: FetchJson; previous?: DrugIds; today: string; apiKey?: string; labelSetids?: string[] },
): Promise<RowResult> {
  const prev = opts.previous;
  const ids: DrugIds = { match: {}, checked: opts.today };
  const review: ReviewLine[] = [];

  const setids = setidsInText(drug.note).filter((s) => SETID_PATTERN.test(s.toLowerCase())).map((s) => s.toLowerCase());
  if (prev?.match.setids === "manual" && prev.setids) {
    ids.setids = prev.setids;
    ids.match.setids = "manual";
  } else if (opts.labelSetids?.length) {
    ids.setids = [...new Set([...opts.labelSetids.map((s) => s.toLowerCase()), ...setids])];
    ids.match.setids = "label-setid";
  } else if (setids.length) {
    ids.setids = [...new Set(setids)];
    ids.match.setids = "note-setid";
  }

  for (const field of ["rxcui", "unii"] as const) {
    if (prev?.match[field] === "manual" && prev[field]) {
      ids[field] = prev[field];
      ids.match[field] = "manual";
      continue;
    }
    // RxNorm covers drugs; herbs, foods and peptides are matched by UNII only.
    if (field === "rxcui" && drug.kind !== "drug") continue;
    if (!opts.fetchJson) {
      if (prev?.[field]) {
        ids[field] = prev[field];
        ids.match[field] = prev.match[field];
      }
      continue;
    }
    let found: string[] = [];
    let failed = false;
    for (const name of lookupNames(drug)) {
      try {
        found = field === "rxcui"
          ? await rxcuiCandidates(name, opts.fetchJson)
          : await uniiCandidates(name, opts.fetchJson, opts.apiKey);
      } catch {
        failed = true;
        found = [];
      }
      if (found.length) break;
    }
    if (found.length === 1) {
      ids[field] = found[0];
      ids.match[field] = field === "rxcui" ? "rxnorm-exact" : "unii-exact";
    } else if (failed && prev?.[field]) {
      ids[field] = prev[field];
      ids.match[field] = prev.match[field];
    } else {
      review.push({
        id: drug.id,
        name: drug.name,
        field,
        reason: failed ? "lookup failed" : found.length ? "more than one exact match" : "no exact match",
        candidates: found.join(" "),
      });
    }
  }
  return { ids, review };
}

export function reviewCsv(lines: ReviewLine[]): string {
  const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const rows = lines.map((l) => [l.id, l.name, l.field, l.reason, l.candidates].map(cell).join(","));
  return ["id,name,field,reason,candidates", ...rows].join("\n") + "\n";
}
