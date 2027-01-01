import type { ReactNode } from 'react'
import { Globe2 } from 'lucide-react'
import { Select } from '@coworker/ui/primitives'
import type { AdminLanguage, TranslateFn } from '../i18n/admin'
import styles from './ErrorTopbar.module.css'

export interface ErrorTopbarProps {
  readonly t: TranslateFn
  readonly language: AdminLanguage
  readonly onLanguageChange: (language: AdminLanguage) => void
  readonly themeSwitch?: ReactNode
}

export function ErrorTopbar({ t, language, onLanguageChange, themeSwitch }: ErrorTopbarProps) {
  return (
    <header className={styles.topbar}>
      <a className={styles.brand} href="/">
        <img className={styles.brandMark} src="/favicon.png" alt="" />
        <span className={styles.brandTitle}>{t('common.coworker_status')}</span>
      </a>
      <div className={styles.actions}>
        <div className={styles.preferences}>
          {themeSwitch ? <span className={styles.themeSlot}>{themeSwitch}</span> : null}
          {themeSwitch ? <span className={styles.preferenceDivider} aria-hidden="true" /> : null}
          <Select
            className={styles.languageToggle}
            aria-label={t('web.hub.language')}
            value={language}
            onChange={(value) => {
              if (value === 'zh' || value === 'en') onLanguageChange(value)
            }}
            options={[
              { value: 'zh', label: t('web.hub.language_zh') },
              { value: 'en', label: t('web.hub.language_en') },
            ]}
            leadingIcon={<Globe2 size={14} />}
          />
        </div>
        <span className={styles.topbarDivider} aria-hidden="true" />
        <a className={styles.hubLink} href="/admin">
          {t('web.hub.title')}
          <span aria-hidden="true">↗</span>
        </a>
      </div>
    </header>
  )
}
