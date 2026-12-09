// Create a new file: src/shared/util/translateUtils.ts
import { EMOTION_CATEGORY_NAMES } from '@rita-berenice/shared/util';
import {
  LangCode,
  DEFAULT_LANG,
  LangKey,
  langConstants,
  alertToastConstants,
  EmotionValue,
  GENDER_OPTION,
  GENDER_OPTIONS,
} from '@rita-berenice/shared/config';

// 🎯 Global current language state. CSR-only: the browser resolves the initial
// language synchronously at startup (stored preference > browser language >
// DEFAULT_LANG), so there is no server-injected `window.__INITIAL_LANG__`.
let currentLang: LangCode = DEFAULT_LANG;

export const LANGUAGE_STORAGE_KEY = 'user-preferred-language';

// Synchronous CSR bootstrap: stored user preference first, then the browser
// language (Korean or English), then DEFAULT_LANG. Never touches the network.
export const resolveInitialLanguageSync = (): LangCode => {
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (stored === 'kor' || stored === 'eng') {
        return stored;
      }
    } catch {
      // Private-mode or unavailable storage: fall through to browser language.
    }
    const browserLang = typeof navigator !== 'undefined' ? navigator.language || '' : '';
    if (browserLang.toLowerCase().startsWith('ko')) {
      return 'kor';
    }
    if (browserLang.toLowerCase().startsWith('en')) {
      return 'eng';
    }
  }
  return DEFAULT_LANG;
};

// HTML and the authentication SDK both use BCP 47 language codes.
export const toBrowserLanguage = (lang: LangCode): 'ko' | 'en' => (lang === 'kor' ? 'ko' : 'en');

export const syncDocumentLanguage = (lang: LangCode): void => {
  if (typeof document !== 'undefined') document.documentElement.lang = toBrowserLanguage(lang);
};

// 🎯 Function for LanguageProvider to update global state
export const setCurrentLang = (lang: LangCode): void => {
  currentLang = lang;
};

export const initializeTranslationLanguage = (lang?: unknown): LangCode => {
  // An explicit valid language always wins (tests, storybook-style mounts).
  // Anything else — including `undefined` at CSR startup — resolves through
  // the synchronous stored-preference > browser-language > default chain.
  const resolvedLang = lang === 'kor' || lang === 'eng' ? lang : resolveInitialLanguageSync();
  setCurrentLang(resolvedLang);
  syncDocumentLanguage(resolvedLang);
  return resolvedLang;
};

// 🎯 Function to get current language
export const getCurrentLang = (): LangCode => {
  return currentLang;
};

/**
 * Retrieves the appropriate text for a given key based on the selected language.
 * Defaults to the DEFAULT_LANG if the specified language or text is not found.
 *
 * @param key The key of the text to retrieve from langConstants.
 * @param lang The desired language. Defaults to DEFAULT_LANG.
 * @returns The localized string.
 */
export const getLangText = (key: LangKey, lang?: LangCode): string => {
  const useLang = lang || currentLang;
  const record = langConstants[key];

  if (!record) {
    console.warn(`Language constant not found for key: ${key}`);
    return key; // Return the key as a fallback for missing entries
  }

  return record[useLang] || record[DEFAULT_LANG];
};

/**
 * `getLangText` plus `{token}` interpolation, for sentences that report values only the caller knows.
 *
 * Several screens must say something like "4 derived index rows deactivated" where the number comes from
 * a server plan. Putting that number in the catalog means a key per count, which is unusable; leaving the
 * whole sentence in the component means the wording cannot be translated or reused. A `{token}` in the
 * catalog entry and this function is the smallest thing that keeps both the wording and the counts in one
 * place.
 *
 * Two deliberate rules, both about not lying through a fallback:
 *
 * - **A missing token is left as written.** Replacing `{count}` with an empty string would render
 *   "rows deactivated now" as a complete, confident sentence with a number silently missing. The visible
 *   `{count}` is a defect a reviewer can see; a fluent lie is not.
 * - **A leftover `{token}` is not a crash.** This is presentation, so an unexpected shape degrades to
 *   visibly-unfilled text rather than throwing inside a render.
 */
export const formatLang = (key: LangKey, params?: Record<string, string | number>, lang?: LangCode): string => {
  const text = getLangText(key, lang);
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (token, name: string) => {
    const value = params[name];
    return value === undefined ? token : String(value);
  });
};

/**
 * Retrieves the appropriate text for a given key based on the selected language.
 * Defaults to the DEFAULT_LANG if the specified language or text is not found.
 *
 * @param key The key of the text to retrieve from langConstants.
 * @param lang The desired language. Defaults to DEFAULT_LANG.
 * @returns The localized string.
 */
export const getLangAlertText = (key: LangKey, lang?: LangCode): string => {
  const useLang = lang || currentLang;
  const record = alertToastConstants[key];

  if (!record) {
    return key; // Return the key as a fallback for missing entries
  }

  return record[useLang] || record[DEFAULT_LANG];
};

export const emotionToLangKey = (emotion: EmotionValue): LangKey => emotion.toUpperCase() as LangKey;

export const genderToLangKey = (gender: GENDER_OPTION): LangKey => gender.toUpperCase() as LangKey;

export const getEmotionSelectLabel = () => {
  return Object.entries(EMOTION_CATEGORY_NAMES).map(([key, value]) => ({
    key: value,
    label: getLangText(emotionToLangKey(value)),
    emotionKey: parseInt(key),
  }));
};

export const getGenderSelectLabel = () => {
  return GENDER_OPTIONS.map((option) => ({
    key: option,
    label: getLangText(genderToLangKey(option)),
  }));
};
