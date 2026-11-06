/** Lowercase, collapse whitespace, and normalise common punctuation for tolerant string compares. */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function similarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// LLMs asked to quote verbatim routinely reproduce the sense of a passage while drifting on
// punctuation, capitalization, or a word here and there. An exact substring match rejects
// those faithful-but-not-byte-identical quotes, so after the fast exact path fails we also
// accept a close paraphrase: a contiguous run of source words (anchor word count, +/-1) whose
// edit-distance ratio to the anchor clears ANCHOR_MATCH_THRESHOLD.
const ANCHOR_MATCH_THRESHOLD = 0.82;

/**
 * Whether `anchor` is quoted (exactly or as a close paraphrase) somewhere in `text`.
 * Used to ground a model's claimed quote against the source it says it drew it from.
 */
export function hasAnchor(text: string, anchor: string): boolean {
  const needle = normalizeForMatch(anchor);
  if (needle.length < 8) return false;
  const haystack = normalizeForMatch(text);
  if (haystack.includes(needle)) return true;

  const words = haystack.split(" ");
  const anchorWordCount = needle.split(" ").length;
  const minWindow = Math.max(1, anchorWordCount - 1);
  const maxWindow = anchorWordCount + 1;
  for (let windowSize = minWindow; windowSize <= maxWindow; windowSize += 1) {
    for (let start = 0; start + windowSize <= words.length; start += 1) {
      const windowText = words.slice(start, start + windowSize).join(" ");
      if (similarity(windowText, needle) >= ANCHOR_MATCH_THRESHOLD) return true;
    }
  }
  return false;
}

const NEAR_IDENTICAL_THRESHOLD = 0.9;

/**
 * Whether two strings are the same claim restated (identical, or trivially reworded), as
 * opposed to two genuinely different claims. Two anchors this close can never be opposing
 * sides of a contradiction, whatever their surrounding context says.
 */
export function isNearIdentical(a: string, b: string): boolean {
  return similarity(normalizeForMatch(a), normalizeForMatch(b)) >= NEAR_IDENTICAL_THRESHOLD;
}
