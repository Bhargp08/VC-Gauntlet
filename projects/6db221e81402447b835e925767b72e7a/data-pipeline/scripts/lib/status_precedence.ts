const precedence: Record<string, number> = {
  sec_edgar_formd: 1,
  kaggle_crunchbase: 2,
  wikidata: 2,
  sec_edgar_public: 3,
  yc_directory: 4,
};

/** Call before any status write, including an unknown-status fill. */
export function canWriteStatus(currentSource: string | null, incomingSource: string): boolean {
  return rank(incomingSource) >= rank(currentSource);
}

export function rank(source: string | null): number {
  return source !== null && Object.hasOwn(precedence, source) ? precedence[source] : 0;
}
