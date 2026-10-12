/** Shared exact-match policy for outcomes importers; never use fuzzy matching. */
export function normalizeName(name: string): string {
  let value = name.trim().toLowerCase().replace(/\./g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const suffix = /(?:^|\s)(?:inc|incorporated|llc|corp|corporation|co|company|ltd|limited|lp|plc)$/;
  while (suffix.test(value)) value = value.replace(suffix, '').trim();
  return value;
}
