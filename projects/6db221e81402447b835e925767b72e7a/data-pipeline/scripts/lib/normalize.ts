/** Shared exact-match policy for company importers; does not resolve aliases. */
export function normalizeName(name: string): string {
  let normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  const suffix = /(?:[\s,]+)(?:incorporated|inc|l\.?l\.?c|corporation|corp|limited|ltd|company|co|plc)\.?$/;
  // Repeated suffixes ("Example Co., Ltd.") are stripped one at a time.
  while (suffix.test(normalized)) {
    normalized = normalized.replace(suffix, '').replace(/[\s,]+$/, '');
  }
  return normalized;
}
