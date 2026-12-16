/**
 * Standard identifiers for catalog rows, kept beside the catalog instead of in it.
 * RxCUI (RxNorm) for prescription and OTC drugs, UNII (FDA GSRS) for any substance
 * including supplements, botanicals and peptides, and DailyMed setids.
 *
 * Filled by scripts/id-map.ts. Exact matches go in automatically; anything else goes
 * to reference/drug-ids-review.csv for a person to settle, and a row marked
 * "manual" is never overwritten by the script.
 *
 * Server and build code only. Do not import this from catalog.ts or any client
 * view: it would put the whole id table into the catalog chunk.
 */
import file from "./reference/drug-ids.json" with { type: "json" };

/** How a value got here. "manual" rows are hand-checked and kept as they are. */
/** "label-setid": the setid of this drug's own label, already cited by a label contraindication pin. */
export type IdMatch = "rxnorm-exact" | "unii-exact" | "note-setid" | "label-setid" | "manual";

export interface DrugIds {
  rxcui?: string;
  unii?: string;
  setids?: string[];
  /** One entry per field that is set, saying how it was matched. */
  match: Partial<Record<"rxcui" | "unii" | "setids", IdMatch>>;
  /** YYYY-MM-DD the row was last checked against its source. */
  checked: string;
}

export interface DrugIdsFile {
  generated: string;
  sources: string[];
  rows: Record<string, DrugIds>;
}

export const DRUG_IDS = file as DrugIdsFile;

export function drugIdsFor(id: string): DrugIds | undefined {
  return Object.hasOwn(DRUG_IDS.rows, id) ? DRUG_IDS.rows[id] : undefined;
}

export const RXCUI_PATTERN = /^\d{1,8}$/;
export const UNII_PATTERN = /^[0-9A-Z]{10}$/;
export const SETID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
