// CSR-only language provider with synchronous stored and browser language detection.
import React, { createContext, useState, useContext, FC, ReactNode, useMemo, useEffect } from 'react';
import { LangCode } from '@rita-berenice/shared/config';
import SuperTokens from 'supertokens-auth-react';
import {
  LANGUAGE_STORAGE_KEY,
  resolveInitialLanguageSync,
  setCurrentLang,
  syncDocumentLanguage,
  toBrowserLanguage,
} from '../util/translateUtils.js';

interface LanguageContextType {
  lang: LangCode;
  toggleLang: () => void;
  setLang: (language: LangCode) => void;
}
interface LanguageProviderProps {
  children: ReactNode;
}
const LanguageContext = createContext<LanguageContextType | undefined>(undefined);
export const LanguageProvider: FC<LanguageProviderProps> = ({ children }) => {
  const [lang, setLang] = useState<LangCode>(() => resolveInitialLanguageSync());

  useEffect(() => {
    setCurrentLang(lang);
    syncDocumentLanguage(lang);
    void SuperTokens.changeLanguage(toBrowserLanguage(lang));
  }, [lang]);

  const setLangWithSync = (language: LangCode) => {
    setLang(language);
    setCurrentLang(language);
    syncDocumentLanguage(language);
    void SuperTokens.changeLanguage(toBrowserLanguage(language));
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    } catch {
      // The in-memory language remains usable when storage is unavailable.
    }
  };

  const toggleLang = () => setLangWithSync(lang === 'kor' ? 'eng' : 'kor');
  const value = useMemo(() => ({ lang, toggleLang, setLang: setLangWithSync }), [lang]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
};

export const useLanguage = (): LanguageContextType => {
  const context = useContext(LanguageContext);
  if (context === undefined) throw new Error('useLanguage must be used within a LanguageProvider');
  return context;
};
