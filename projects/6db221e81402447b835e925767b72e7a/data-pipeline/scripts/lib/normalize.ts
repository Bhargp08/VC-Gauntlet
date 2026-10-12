/** Exact cross-source matching only; this deliberately does not perform fuzzy dedup. */
export function normalizeName(name: string): string {
  return name.toLowerCase().trim()
    .replace(/\b(l\s*\.\s*l\s*\.\s*c|l\s*\.\s*p)\b\.?/gu, match => match.replace(/[.\s]/gu, ''))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/(?:\s+(?:inc|incorporated|llc|corp|corporation|company|co|ltd|limited|lp|plc))+$/u, '')
    .trim();
}
