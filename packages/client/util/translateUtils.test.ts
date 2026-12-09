import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_LANG, LANG_KEYS } from '@rita-berenice/shared/config';
import {
  getCurrentLang,
  getLangText,
  initializeTranslationLanguage,
  LANGUAGE_STORAGE_KEY,
  resolveInitialLanguageSync,
} from './translateUtils.js';

test('translation bootstrap uses the same explicit language for the initial render', () => {
  assert.equal(initializeTranslationLanguage('eng'), 'eng');
  assert.equal(getCurrentLang(), 'eng');
  assert.equal(getLangText(LANG_KEYS.CHARACTERS), 'Characters');

  assert.equal(initializeTranslationLanguage('kor'), 'kor');
  assert.equal(getCurrentLang(), 'kor');
  assert.equal(getLangText(LANG_KEYS.CHARACTERS), '캐릭터');
});

test('translation bootstrap rejects invalid serialized language values', () => {
  assert.equal(initializeTranslationLanguage('invalid'), DEFAULT_LANG);
  assert.equal(getCurrentLang(), DEFAULT_LANG);
});

test('CSR bootstrap without a DOM falls back to the default language', () => {
  assert.equal(resolveInitialLanguageSync(), DEFAULT_LANG);
  assert.equal(initializeTranslationLanguage(), DEFAULT_LANG);
  assert.equal(getCurrentLang(), DEFAULT_LANG);
});

test('CSR bootstrap prefers the stored user language over the browser language', () => {
  const globals = globalThis as Record<string, unknown>;
  const savedWindow = globals.window;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    const store = new Map<string, string>([[LANGUAGE_STORAGE_KEY, 'eng']]);
    globals.window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'ko-KR' },
      configurable: true,
      writable: true,
    });
    assert.equal(resolveInitialLanguageSync(), 'eng');
    assert.equal(initializeTranslationLanguage(), 'eng');
  } finally {
    if (savedWindow === undefined) {
      delete globals.window;
    } else {
      globals.window = savedWindow;
    }
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    initializeTranslationLanguage(DEFAULT_LANG);
  }
});

test('CSR bootstrap uses the supported browser language and falls back for other languages', () => {
  const globals = globalThis as Record<string, unknown>;
  const savedWindow = globals.window;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    globals.window = {
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'ko-KR' },
      configurable: true,
      writable: true,
    });
    assert.equal(resolveInitialLanguageSync(), 'kor');

    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US' },
      configurable: true,
      writable: true,
    });
    assert.equal(resolveInitialLanguageSync(), 'eng');

    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'fr-CA' },
      configurable: true,
      writable: true,
    });
    assert.equal(resolveInitialLanguageSync(), DEFAULT_LANG);
  } finally {
    if (savedWindow === undefined) {
      delete globals.window;
    } else {
      globals.window = savedWindow;
    }
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    initializeTranslationLanguage(DEFAULT_LANG);
  }
});
