/** Shared exact matching policy from the Form D spec; never fuzzy matches. */
export function normalizeName(name: string): string {
  return name.toLowerCase().trim()
    .replace(/\bl\s*\.\s*l\s*\.\s*c\s*\.?/g, 'llc')
    .replace(/\bl\s*\.\s*p\s*\.?/g, 'lp')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/(?:\s+(?:inc|incorporated|llc|corp|corporation|co|ltd|limited|lp|plc))+$/u, '').trim();
}
