// Types for the exports of check-provenance.mjs, for the tests that import it.

/** The part of the registry's package document the check reads. */
export interface Packument {
  versions?: Record<string, unknown>;
}

export function parseBaseline(text: string): {
  baseline: Map<string, string>;
  lines: Map<string, number>;
  errors: string[];
};

export function hasProvenance(manifest: unknown): boolean;

export function findMissingProvenance(
  packument: Packument,
  baseline: ReadonlyMap<string, string>,
): string[];

export function findUnpublishedBaseline(
  packument: Packument,
  baseline: ReadonlyMap<string, string>,
): string[];
