/**
 * Canonical-term spelling comparison and field-aware replacement.
 *
 * Everything here is derived from the term map that is actually stored for a character. There is
 * no literal list of known misspellings: a spelling is judged a noncanonical variant because it is
 * close to a canonical English term that is relevant to the source text. That keeps the audit
 * working for any future proper noun instead of only for the terms that were spelled wrong once.
 */
import { TermReplacementKind } from '@rita-berenice/shared/domain';

/** Canonical terms shorter than this are never fuzzy-matched; see `isNoncanonicalVariantOf`. */
const MIN_FUZZY_CANONICAL_LENGTH = 6;
/** Long canonical names tolerate one more edit before the match is considered a different name. */
const LONG_CANONICAL_LENGTH = 9;
const MIN_SHARED_PREFIX = 3;

export const normalizeTermForComparison = (value: string): string => value.toLowerCase().replace(/[^a-z]/g, '');

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Levenshtein distance that gives up once every cell in a row exceeds `max`. Returns `max + 1` for
 * any pair that is further apart, so callers can compare against `max` directly.
 */
export const boundedEditDistance = (left: string, right: string, max = 2): number => {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    let rowMin = row;
    for (let column = 1; column <= right.length; column++) {
      const value = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
      current[column] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return max + 1;
    previous = current;
  }
  return previous[right.length]!;
};

export interface CanonicalTermEntry {
  koreanTerm: string;
  /** The stored canonical English spelling, in its authored casing. */
  canonical: string;
  normalized: string;
}

export interface CanonicalTermIndex {
  entries: CanonicalTermEntry[];
  /**
   * When present, only terms whose Korean spelling occurs in the text are judged. Enrichment
   * validation uses this so an unrelated character name in generated prose is never flagged.
   */
  requireKoreanPresence?: boolean;
}

/** Builds the comparison index from a `koreanTerm -> englishTerm` map. */
export const buildCanonicalTermIndex = (
  termMap: Iterable<readonly [string, string]>,
  options: { requireKoreanPresence?: boolean } = {},
): CanonicalTermIndex => ({
  entries: Array.from(termMap).map(([koreanTerm, englishTerm]) => ({
    koreanTerm,
    canonical: englishTerm,
    normalized: normalizeTermForComparison(englishTerm),
  })),
  requireKoreanPresence: options.requireKoreanPresence,
});

/**
 * Decides whether `token` is a misspelling of `entry.canonical`.
 *
 * The rules are deliberately conservative, because a false positive rewrites correct prose:
 * - only alphabetic canonical names of at least five characters are considered at all;
 * - only names whose normalized form is at least six characters are fuzzy-matched, so `Seoul` never
 *   drags in `Seol` or `Seolmari`;
 * - the first three normalized characters must agree, which is what keeps two genuinely different
 *   names apart;
 * - English pluralization is not a spelling error.
 */
export const isNoncanonicalVariantOf = (token: string, entry: CanonicalTermEntry): boolean => {
  if (!/^[A-Za-z-]{5,}$/.test(entry.canonical)) return false;
  const lower = token.toLowerCase();
  if (lower === entry.canonical.toLowerCase()) return false;
  if (entry.normalized.length < MIN_FUZZY_CANONICAL_LENGTH) return false;
  const normalized = normalizeTermForComparison(token);
  if (!normalized) return false;
  if (normalized === `${entry.normalized}s`) return false;
  if (normalized.slice(0, MIN_SHARED_PREFIX) !== entry.normalized.slice(0, MIN_SHARED_PREFIX)) return false;
  const threshold = entry.normalized.length >= LONG_CANONICAL_LENGTH ? 2 : 1;
  return boundedEditDistance(normalized, entry.normalized, threshold) <= threshold;
};

/**
 * Tokens are split on every non-alphanumeric separator, keeping hyphens inside a name so
 * `anti-magic` stays one token. Prose and token-shaped values are read the same way on purpose: a
 * memory chunk can quote a flag such as `sample_character_cares_for_sampletermold`, and a spelling audit that missed
 * it there would leave exactly the value this feature exists to fix.
 */
const SEPARATOR_AWARE_TOKEN = /[A-Za-z]+(?:-[A-Za-z]+)*/g;

export interface DetectedVariant {
  /** The spelling as it appears in the text. */
  variant: string;
  /** The canonical spelling it should become. */
  canonical: string;
}

/**
 * Reports every noncanonical variant of an indexed canonical term found in `text`.
 *
 * `canonicalFilter` narrows the result to the terms a caller is changing, so one character's audit
 * never proposes rewriting another proper noun.
 */
export const findNoncanonicalVariants = (
  text: string,
  index: CanonicalTermIndex,
  canonicalFilter?: (entry: CanonicalTermEntry) => boolean,
): DetectedVariant[] => {
  if (!text || index.entries.length === 0) return [];
  const relevant = index.entries.filter((entry) => {
    if (canonicalFilter && !canonicalFilter(entry)) return false;
    if (index.requireKoreanPresence && !text.includes(entry.koreanTerm)) return false;
    return true;
  });
  if (relevant.length === 0) return [];

  const found = new Map<string, DetectedVariant>();
  for (const token of text.matchAll(SEPARATOR_AWARE_TOKEN)) {
    const value = token[0];
    const key = value.toLowerCase();
    if (found.has(key)) continue;
    for (const entry of relevant) {
      if (isNoncanonicalVariantOf(value, entry)) {
        // A token that equals an indexed canonical exactly is never a variant, even if it is close
        // to a different canonical term. Two names one edit apart are not interchangeable.
        const isCanonical = index.entries.some((other) => other.canonical.toLowerCase() === key);
        if (isCanonical) break;
        // The first spelling seen is reported as written, so a reviewer sees the real text.
        found.set(key, { variant: value, canonical: entry.canonical });
        break;
      }
    }
  }
  return Array.from(found.values());
};

export interface TermReplacementRule {
  from: string;
  to: string;
}

export interface TermReplacerResult {
  text: string;
  changed: boolean;
  /** Distinct source spellings that were replaced, for preview reporting. */
  matched: string[];
}

const applyCasing = (matched: string, canonical: string): string => {
  if (matched === matched.toLowerCase()) return canonical.toLowerCase();
  if (matched === matched.toUpperCase() && matched.length > 1) return canonical.toUpperCase();
  return canonical;
};

/**
 * Builds a deterministic replacer for one field kind.
 *
 * `prose` preserves a trailing possessive or plural, so "the SampleTermOlds" and "SampleTermOld's realm" become
 * "the SampleTerms" and "SampleTerm's realm". `token` matches whole snake_case and `type:name` values only,
 * so replacing `sampletermold` can never corrupt an unrelated word that merely starts with the same three
 * letters. Longer spellings win over shorter ones, so `anti-magicia` is not partially rewritten by
 * an `antimagic` rule.
 */
export const createTermReplacer = (
  rules: TermReplacementRule[],
  kind: TermReplacementKind,
): ((text: string) => TermReplacerResult) => {
  const usable = rules
    .map((rule) => ({ from: rule.from.trim(), to: rule.to.trim() }))
    .filter((rule) => rule.from.length > 0 && rule.to.length > 0 && rule.from.toLowerCase() !== rule.to.toLowerCase())
    .sort((left, right) => right.from.length - left.from.length || left.from.localeCompare(right.from));
  if (usable.length === 0) return (text: string) => ({ text, changed: false, matched: [] });

  const byLowercase = new Map(usable.map((rule) => [rule.from.toLowerCase(), rule]));
  const alternation = usable.map((rule) => escapeRegExp(rule.from)).join('|');
  // The boundary is alphanumeric in both modes, because a name is frequently embedded in a larger
  // identifier: `sample_character_cares_for_sampletermold` in a flag, `character:SampleTermOld` in an entity, and even
  // `sample_character_cares_for_sampletermold` quoted inside a prose memory chunk. `_`, `:` and `-` are separators,
  // never part of the name, so a replacement lands exactly on the name and not on its neighbours.
  const prefix = '(?<![A-Za-z0-9])';
  // Only prose carries a possessive or a plural; a snake_case token has neither.
  const suffix = kind === 'prose' ? "((?:'s|es|s)?)(?![A-Za-z0-9])" : '(?![A-Za-z0-9])';
  const pattern = new RegExp(`${prefix}(${alternation})${suffix}`, 'gi');

  return (text: string): TermReplacerResult => {
    if (!text) return { text, changed: false, matched: [] };
    const matched = new Set<string>();
    const replaced = text.replace(pattern, (whole: string, base: string, infix?: string | number) => {
      const rule = byLowercase.get(base.toLowerCase());
      if (!rule) return whole;
      matched.add(base);
      // `infix` is the possessive/plural group in prose mode. In token mode the pattern has a
      // single group, so the second argument is the match offset and must not be treated as text.
      return `${applyCasing(base, rule.to)}${typeof infix === 'string' ? infix : ''}`;
    });
    if (replaced === text) return { text, changed: false, matched: [] };
    return { text: replaced, changed: true, matched: Array.from(matched).sort() };
  };
};

/** Replaces inside each element of a string list and reports which indexes changed. */
export const replaceInStringList = (
  values: readonly string[] | undefined,
  replacer: (text: string) => TermReplacerResult,
): { values: string[]; changes: Array<{ index: number; before: string; after: string; matched: string[] }> } => {
  const next: string[] = [];
  const changes: Array<{ index: number; before: string; after: string; matched: string[] }> = [];
  (values ?? []).forEach((value, index) => {
    const result = replacer(value);
    next.push(result.changed ? result.text : value);
    if (result.changed) changes.push({ index, before: value, after: result.text, matched: result.matched });
  });
  return { values: next, changes };
};
