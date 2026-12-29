import { Button } from '@coworker/ui/primitives'
import { t } from '../i18n/admin'
import type { WebReleaseMismatch } from '../runtime/browserHost'
import styles from './ReleaseMismatchBanner.module.css'

export function ReleaseMismatchBanner({ mismatch }: { readonly mismatch: WebReleaseMismatch }) {
  return (
    <div className={styles.banner} role="alert" data-cw-release-mismatch="true">
      <div className={styles.message}>
        <span>{t('服务端已更新，请刷新页面以继续加载最新插件。')}</span>
        <span className={styles.meta}>
          {mismatch.initial.hash} → {mismatch.current.hash}
        </span>
      </div>
      <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
        {t('刷新页面')}
      </Button>
    </div>
  )
}
