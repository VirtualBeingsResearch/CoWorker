import { useId, type MouseEvent, type ReactNode } from 'react'
import { CopyButton, NoticeBanner } from '@coworker/ui/patterns'
import styles from './ErrorStateCard.module.css'

export type ErrorStateVariant = 'public-404' | 'admin-404' | 'crash'

export interface ErrorStateCardProps {
  readonly variant: ErrorStateVariant
  readonly kaomoji: string
  readonly badgeLabel: string
  readonly title: string
  readonly description: string
  readonly pathLabel?: string
  readonly pathStatusTag?: string
  readonly noticeMessage?: string
  readonly errorDiagnostic?: {
    readonly tagLabel: string
    readonly code: string
    readonly message: string
    readonly copyLabel: string
    readonly copiedLabel: string
    readonly copyPayload: string
  }
  readonly quickLinks?: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly href: string
    readonly onClick?: (event: MouseEvent<HTMLAnchorElement>) => void
  }>
  readonly quickLinksTitle?: string
  readonly actions: ReactNode
  readonly footerLeft?: ReactNode
  readonly footerRight?: ReactNode
  readonly align?: 'center' | 'start'
}

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ')
}

export interface ErrorStateActionLinkProps {
  readonly href: string
  readonly variant?: 'primary' | 'outline' | 'ghost'
  readonly onClick?: (event: MouseEvent<HTMLAnchorElement>) => void
  readonly children: ReactNode
}

export function ErrorStateActionLink({
  href,
  variant = 'outline',
  onClick,
  children,
}: ErrorStateActionLinkProps) {
  return (
    <a href={href} className={styles.actionLink} data-cw-variant={variant} onClick={onClick}>
      {children}
    </a>
  )
}

export function ErrorStateCard({
  variant,
  kaomoji,
  badgeLabel,
  title,
  description,
  pathLabel,
  pathStatusTag,
  noticeMessage,
  errorDiagnostic,
  quickLinks,
  quickLinksTitle,
  actions,
  footerLeft,
  footerRight,
  align = 'center',
}: ErrorStateCardProps) {
  const titleId = useId()
  const variantClass =
    variant === 'admin-404'
      ? styles.variantAdmin
      : variant === 'crash'
        ? styles.variantCrash
        : styles.variantPublic
  const TitleTag = variant === 'admin-404' ? 'h2' : 'h1'

  return (
    <div
      className={cx(styles.stage, variant === 'admin-404' && styles.stageAdmin)}
      data-cw-error-variant={variant}
    >
      <section
        className={cx(
          styles.card,
          variantClass,
          align === 'start' ? styles.alignStart : styles.alignCenter,
        )}
        aria-labelledby={titleId}
      >
        <div className={styles.kaomojiStage}>
          <span className={styles.kaomoji} aria-hidden="true">
            {kaomoji}
          </span>
          <span className={styles.badge}>{badgeLabel}</span>
        </div>
        <header className={styles.header}>
          <TitleTag id={titleId} className={styles.title}>
            {title}
          </TitleTag>
          <p className={styles.description}>{description}</p>
        </header>
        {pathLabel ? (
          <div className={styles.pathBar}>
            <span className={styles.pathDot} aria-hidden="true" />
            <code className={styles.pathText} title={pathLabel}>
              {pathLabel}
            </code>
            {pathStatusTag ? <span className={styles.pathStatus}>{pathStatusTag}</span> : null}
          </div>
        ) : null}
        {noticeMessage ? (
          <NoticeBanner tone="info" className={styles.notice}>
            {noticeMessage}
          </NoticeBanner>
        ) : null}
        {errorDiagnostic ? (
          <div className={styles.diagnostic}>
            <div className={styles.diagnosticHead}>
              <span className={styles.diagnosticTag}>{errorDiagnostic.tagLabel}</span>
              <code className={styles.diagnosticCode}>{errorDiagnostic.code}</code>
              <CopyButton
                className={styles.copyButton}
                value={errorDiagnostic.copyPayload}
                label={errorDiagnostic.copyLabel}
                copiedLabel={errorDiagnostic.copiedLabel}
                variant="outline"
                size="sm"
                resetDelayMs={2000}
              />
            </div>
            <p className={styles.diagnosticMessage}>{errorDiagnostic.message}</p>
          </div>
        ) : null}
        {quickLinks && quickLinks.length > 0 ? (
          <div className={styles.quickLinks}>
            {quickLinksTitle ? (
              <span className={styles.quickLinksTitle}>{quickLinksTitle}</span>
            ) : null}
            <div className={styles.quickLinksList}>
              {quickLinks.map((link) => (
                <a
                  key={link.id}
                  className={styles.quickLink}
                  href={link.href}
                  onClick={link.onClick}
                >
                  {link.label}
                </a>
              ))}
            </div>
          </div>
        ) : null}
        <div className={styles.actions}>{actions}</div>
        {footerLeft || footerRight ? (
          <footer className={styles.footer}>
            {footerLeft ? <div className={styles.footerLeft}>{footerLeft}</div> : null}
            {footerRight ? <div className={styles.footerRight}>{footerRight}</div> : null}
          </footer>
        ) : null}
      </section>
    </div>
  )
}
