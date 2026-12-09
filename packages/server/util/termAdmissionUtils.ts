/**
 * Canonical term admission.
 *
 * This deterministic gate checks whether a candidate is structurally valid and grounded in its
 * source text. It makes no provider calls. Automatic candidates require source evidence; manually
 * entered terms use the same structure checks but may be intentionally absent from the source.
 */

/** Hangul syllables and jamo. A canonical term's Korean side must contain at least one. */
const HANGUL = /[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/;

/** Control characters and line breaks, which would corrupt `snake_case` flags and `type:name` entities. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export const TERM_ADMISSION_LIMITS = {
  koreanTerm: 80,
  englishTerm: 120,
} as const;

/**
 * Whitespace-insensitive matching.
 *
 * A Korean proper noun is often written with a space that a model drops, or with irregular spacing.
 * Collapsing runs of whitespace on both sides means grounding asks "is this the same text", which is
 * the question that matters, rather than "is this byte-identical", which would reject real names over
 * formatting the author never intended to change.
 */
const collapseWhitespace = (value: string): string => value.replace(/\s+/gu, ' ').trim();

/** Stable comparison key for Korean terms, independent of Unicode composition and spacing. */
export const normalizeKoreanTermKey = (value: string): string =>
  collapseWhitespace((value ?? '').normalize('NFC')).replace(/\s/gu, '');

/** Index applicable names once, keeping the character spelling for any equivalent session name. */
export const indexCanonicalPromptTerms = <T extends { koreanTerm: string; englishTerm: string }>(
  characterTerms: Iterable<T>,
  sessionTerms: Iterable<T>,
): Map<string, T> => {
  const byKorean = new Map<string, T>();
  for (const scope of [characterTerms, sessionTerms]) {
    for (const term of scope) {
      const key = normalizeKoreanTermKey(term.koreanTerm);
      if (key && !byKorean.has(key)) byKorean.set(key, term);
    }
  }
  return byKorean;
};

export const buildCanonicalPromptTermMap = (
  characterTerms: Iterable<{ koreanTerm: string; englishTerm: string }>,
  sessionTerms: Iterable<{ koreanTerm: string; englishTerm: string }>,
): Map<string, string> =>
  new Map(
    [...indexCanonicalPromptTerms(characterTerms, sessionTerms).values()].map(({ koreanTerm, englishTerm }) => [
      koreanTerm,
      englishTerm,
    ]),
  );

/** These common readings require explicit naming evidence before automatic session registration. */
const ambiguousSessionNames = new Map([
  ['천국', /["“‘]?천국["”’]?\s*(?:이라는|이라고 불리는|이라 불리는|이라 명명된)\s*(?:도시|왕국|마을|섬|행성|장소)/u],
  ['도련님', /(?:이름|별명|코드명)\s*(?:은|이|:)\s*["“‘]?도련님(?=["”’.\s]|$)/u],
]);

export const isAutomaticSessionTermCandidate = (
  value: string,
  source: string | undefined,
  registeredKeys?: ReadonlySet<string>,
): boolean => {
  const key = normalizeKoreanTermKey(value);
  const namingEvidence = ambiguousSessionNames.get(key);
  return Boolean(
    key && !registeredKeys?.has(key) && (!namingEvidence || namingEvidence.test(source?.normalize('NFC') ?? '')),
  );
};

export const containsHangul = (value: string): boolean => HANGUL.test(value);

export type TermAdmissionOrigin = 'automatic' | 'manual';

export const TERM_ADMISSION_REJECTION_REASONS = [
  'empty_korean_term',
  'empty_english_term',
  'korean_term_too_long',
  'english_term_too_long',
  'korean_term_has_control_characters',
  'english_term_has_control_characters',
  'korean_term_is_not_korean',
  'ungrounded_candidate',
  'missing_source_text',
] as const;
export type TermAdmissionRejectionReason = (typeof TERM_ADMISSION_REJECTION_REASONS)[number];

export type TermAdmissionDecision =
  | { admitted: true; koreanTerm: string; englishTerm: string; origin: TermAdmissionOrigin }
  | { admitted: false; reasons: TermAdmissionRejectionReason[]; origin: TermAdmissionOrigin };

export interface TermAdmissionCandidate {
  koreanTerm: string;
  englishTerm: string;
}

export type KoreanTermCandidate = Pick<TermAdmissionCandidate, 'koreanTerm'> &
  Partial<Pick<TermAdmissionCandidate, 'englishTerm'>>;

export const validateKoreanTermStructure = (candidate: KoreanTermCandidate): TermAdmissionRejectionReason[] => {
  const koreanTerm = collapseWhitespace(candidate.koreanTerm ?? '');
  const reasons: TermAdmissionRejectionReason[] = [];
  if (!koreanTerm) reasons.push('empty_korean_term');
  if (koreanTerm.length > TERM_ADMISSION_LIMITS.koreanTerm) reasons.push('korean_term_too_long');
  if (CONTROL_CHARACTERS.test(candidate.koreanTerm ?? '')) reasons.push('korean_term_has_control_characters');
  if (koreanTerm && !containsHangul(koreanTerm)) reasons.push('korean_term_is_not_korean');
  return reasons;
};

/**
 * Validation both origins share.
 *
 * Returns the reasons a candidate is structurally unusable, independent of grounding. A manual term
 * is held to exactly this bar and nothing more.
 */
export const validateTermStructure = (candidate: TermAdmissionCandidate): TermAdmissionRejectionReason[] => {
  const englishTerm = collapseWhitespace(candidate.englishTerm ?? '');
  const reasons = validateKoreanTermStructure(candidate);
  if (!englishTerm) reasons.push('empty_english_term');
  if (englishTerm.length > TERM_ADMISSION_LIMITS.englishTerm) reasons.push('english_term_too_long');
  if (CONTROL_CHARACTERS.test(candidate.englishTerm ?? '')) reasons.push('english_term_has_control_characters');
  return reasons;
};

/**
 * Whether a candidate occurs in the text it was extracted from.
 *
 * This check is based only on source text and does not assume a term is valid from its spelling.
 */
export const isGroundedInSource = (candidate: KoreanTermCandidate, sourceText: string | undefined): boolean => {
  if (!sourceText) return false;
  const koreanTerm = collapseWhitespace(candidate.koreanTerm ?? '');
  if (!koreanTerm) return false;
  return collapseWhitespace(sourceText).includes(koreanTerm);
};

/** Cheap automatic-candidate checks that can run before requesting an English translation. */
export const canTranslateAutomaticTerm = (koreanTerm: string, sourceText: string | undefined): boolean =>
  validateKoreanTermStructure({ koreanTerm }).length === 0 && isGroundedInSource({ koreanTerm }, sourceText);

/**
 * The admission decision for one candidate.
 *
 * `sourceText` is required for `automatic` candidates and ignored for `manual` ones: an automatic
 * candidate has to be grounded in the text that produced it, and a manual one is taken at the
 * author's word.
 */
export const decideTermAdmission = (
  candidate: TermAdmissionCandidate,
  options: { origin: TermAdmissionOrigin; sourceText?: string },
): TermAdmissionDecision => {
  const { origin, sourceText } = options;
  const koreanTerm = collapseWhitespace(candidate.koreanTerm ?? '');
  const englishTerm = collapseWhitespace(candidate.englishTerm ?? '');
  const reasons = validateTermStructure(candidate);

  if (origin === 'automatic' && !reasons.length) {
    if (sourceText === undefined) {
      // Refusing is the safe default. A producer that cannot name its source cannot claim the
      // candidate was grounded, and admitting it is exactly how an ungrounded term gets stored.
      reasons.push('missing_source_text');
    } else if (!isGroundedInSource(candidate, sourceText)) {
      reasons.push('ungrounded_candidate');
    }
  }

  if (reasons.length) return { admitted: false, reasons, origin };
  return { admitted: true, koreanTerm, englishTerm, origin };
};

/** Human-readable text for one rejection reason, for logs and review surfaces. */
export const describeTermAdmissionRejection = (reason: TermAdmissionRejectionReason): string => {
  switch (reason) {
    case 'empty_korean_term':
      return 'The Korean term is empty.';
    case 'empty_english_term':
      return 'The English spelling is empty.';
    case 'korean_term_too_long':
      return `The Korean term is longer than ${TERM_ADMISSION_LIMITS.koreanTerm} characters.`;
    case 'english_term_too_long':
      return `The English spelling is longer than ${TERM_ADMISSION_LIMITS.englishTerm} characters.`;
    case 'korean_term_has_control_characters':
      return 'The Korean term contains a control character or line break.';
    case 'english_term_has_control_characters':
      return 'The English spelling contains a control character or line break.';
    case 'korean_term_is_not_korean':
      return 'The Korean term contains no Hangul, so it is not a Korean proper noun.';
    case 'ungrounded_candidate':
      return 'The Korean term does not occur in the text it was extracted from.';
    case 'missing_source_text':
      return 'No source text was supplied, so the candidate cannot be verified as grounded.';
  }
};
