import { Button } from '@coworker/ui/primitives'
import { useAdminI18n } from '../i18n/admin'
import type { WebReleaseMismatch } from '../runtime/browserHost'
import styles from './ReleaseMismatchBanner.module.css'

export function ReleaseMismatchBanner({ mismatch }: { readonly mismatch: WebReleaseMismatch }) {
  const { t } = useAdminI18n()
  return (
    <div className={styles.banner} role="alert" data-cw-release-mismatch="true">
      <div className={styles.message}>
        <span>{t("common.server_updated_refresh_the_page_to_load")}</span>
        <span className={styles.meta}>
          {mismatch.initial.hash} → {mismatch.current.hash}
        </span>
      </div>
      <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
        {t("common.refresh_page")}
      </Button>
    </div>
  )
}
