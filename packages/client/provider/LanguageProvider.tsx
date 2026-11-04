// CSR-only LanguageProvider with Korean-first detection
import React, { createContext, useState, useContext, FC, ReactNode, useMemo, useEffect } from 'react';
import { LangCode, DEFAULT_LANG } from '@rita-berenice/shared/config';
import { fetchWithTimeout } from '../util/fetchUtils.js';
import { LANGUAGE_STORAGE_KEY, resolveInitialLanguageSync, setCurrentLang } from '../util/translateUtils.js';

interface LanguageContextType {
  lang: LangCode;
  toggleLang: () => void;
  setLang: (language: LangCode) => void;
}
interface LanguageProviderProps {
  children: ReactNode;
}
const LanguageContext = createContext<LanguageContextType | undefined>(undefined);

// Korean-priority detection function
const detectLanguageWithKoreanPriority = async (): Promise<LangCode> => {
  // Get browser language
  const browserLang = typeof window !== 'undefined' ? navigator.language || '' : '';

  // Priority 1: If browser language is Korean (ko-KR, ko, etc.)
  if (browserLang.toLowerCase().startsWith('ko')) {
    return 'kor';
  }

  // Priority 2: Check if user is located in Korea
  try {
    const countryCode = await getUserCountry();
    if (countryCode === 'KR') {
      return 'kor'; // Korean in Korea with English browser → Korean app
    }
  } catch (error) {
    console.warn('Failed to detect location:', error);
  }

  // Priority 3: All other cases use default language
  return DEFAULT_LANG; // 'eng' or whatever your default is
};
// Correct implementation with AbortController
const getUserCountry = async (): Promise<string | undefined> => {
  try {
    const response = await fetchWithTimeout('https://ipapi.co/country_code/', {}, 3000);

    if (response.ok) {
      const countryCode = await response.text();
      return countryCode.trim().toUpperCase();
    }

    throw new Error('IP service failed');
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        console.warn('Request timed out after 3 seconds');
      }

      // Fallback service
      try {
        const response = await fetchWithTimeout('https://ipinfo.io/country', {}, 3000);
        const countryCode = await response.text();
        return countryCode.trim().toUpperCase();
      } catch (fallbackError) {
        console.warn('All country detection services failed');
      }
    }
    console.warn('Unknown error:', error);
    return undefined;
  }
};

export const LanguageProvider: FC<LanguageProviderProps> = ({ children }) => {
  // CSR bootstrap is synchronous: stored preference > browser language > default.
  const getInitialLang = (): LangCode => resolveInitialLanguageSync();

  const [lang, setLang] = useState<LangCode>(getInitialLang);

  // Background enhancement only when the user has no stored preference: an
  // English browser in Korea still gets Korean. Stored choices always win.
  useEffect(() => {
    let cancelled = false;
    let storedPreference: string | undefined;
    try {
      storedPreference = localStorage.getItem(LANGUAGE_STORAGE_KEY) ?? undefined;
    } catch {
      storedPreference = undefined;
    }
    if (storedPreference === 'kor' || storedPreference === 'eng') {
      return;
    }
    detectLanguageWithKoreanPriority().then((detectedLang) => {
      if (cancelled) {
        return;
      }
      let currentPreference: string | undefined;
      try {
        currentPreference = localStorage.getItem(LANGUAGE_STORAGE_KEY) ?? undefined;
      } catch {
        currentPreference = undefined;
      }
      if (!currentPreference) {
        setLang(detectedLang);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setCurrentLang(lang); // Update global state
  }, [lang]);

  // Enhanced setLang with global state sync
  const setLangWithSync = (language: LangCode) => {
    setLang(language); // Update React state
    setCurrentLang(language); // Update global state

    // Save user's manual choice
    if (typeof window !== 'undefined') {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    }
  };

  const toggleLang = () => {
    const newLang = lang === 'kor' ? 'eng' : 'kor';
    setLangWithSync(newLang);
  };

  const value = useMemo(() => ({ lang, toggleLang, setLang: setLangWithSync }), [lang]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
};

export const useLanguage = (): LanguageContextType => {
  const context = useContext(LanguageContext);
  if (context === undefined) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return context;
};
