import { createContext, useContext, type ReactNode } from 'react';

export type DemoLang = 'zh' | 'en';

type Pick = (zh: string, en?: string) => string;

const TextContext = createContext<Pick>((zh) => zh);

export function TextProvider({ lang, children }: { lang: DemoLang; children: ReactNode }) {
  const pick: Pick = (zh, en) => (lang === 'zh' ? zh : (en ?? zh));
  return <TextContext.Provider value={pick}>{children}</TextContext.Provider>;
}

/**
 * Demo-local bilingual helper. Deliberately NOT the product `t()`: the product
 * catalog uses the Chinese string as the key and `adminI18n.test.mjs` forces
 * every `t('…')` call in web/src to register there, which would push demo copy
 * into the shipped bundle. `en` may be omitted when the copy is identical or
 * generic (aria labels); it then falls back to the Chinese string.
 */
export function useText() {
  return useContext(TextContext);
}
