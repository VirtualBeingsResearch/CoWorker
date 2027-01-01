import { useEffect } from 'react'
import { Button } from '@coworker/ui/primitives'
import { useAdminI18n } from '../i18n/admin'
import { ThemeSwitch } from '../theme/ThemeSwitch'
import { ErrorStateActionLink, ErrorStateCard } from './ErrorStateCard'
import { ErrorTopbar } from './ErrorTopbar'
import { formatSafePathForDisplay } from './routeMatch'
import styles from './NotFoundPage.module.css'

export function NotFoundPage() {
  const { language, setLanguage, t, tr } = useAdminI18n()

  useEffect(() => {
    document.title = `404 · ${t('common.coworker_status')}`
  }, [t])

  return (
    <div className={styles.page}>
      <ErrorTopbar
        t={t}
        language={language}
        onLanguageChange={setLanguage}
        themeSwitch={
          <ThemeSwitch
            labels={{
              appearance: t('common.appearance'),
              system: tr('web.hub.status_theme_auto'),
              light: t('common.light'),
              dark: t('common.dark'),
            }}
          />
        }
      />
      <main className={styles.main}>
        <ErrorStateCard
          variant="public-404"
          kaomoji="(・_・?)"
          badgeLabel={t('common.error_404_public_badge')}
          title={t('common.error_404_public_title')}
          description={t('common.error_404_public_desc')}
          pathLabel={`GET ${formatSafePathForDisplay(window.location.pathname)}`}
          pathStatusTag="404"
          actions={
            <>
              <ErrorStateActionLink href="/" variant="primary">
                {t('common.back_to_status_home')}
              </ErrorStateActionLink>
              <ErrorStateActionLink href="/admin" variant="outline">
                {t('common.go_to_admin_hub')}
              </ErrorStateActionLink>
              <Button
                variant="ghost"
                onClick={() => {
                  if (window.history.length > 1) window.history.back()
                  else window.location.assign('/')
                }}
              >
                {t('common.go_back')}
              </Button>
            </>
          }
          footerLeft={
            <span className={styles.serviceStatus}>
              <i className={styles.serviceDot} aria-hidden="true" />
              {tr('common.error_404_service_running')}
            </span>
          }
          footerRight={<span>404 NOT_FOUND</span>}
        />
      </main>
    </div>
  )
}
