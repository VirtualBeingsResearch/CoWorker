import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import css from './NoticeBanner.module.css'

export type NoticeBannerTone = 'info' | 'warning' | 'danger' | 'success' | 'neutral'

export type NoticeBannerProps = Omit<ComponentPropsWithoutRef<'div'>, 'title'> & {
  as?: 'div' | 'aside'
  tone?: NoticeBannerTone
  title?: ReactNode
  actions?: ReactNode
  [key: `data-${string}`]: string | boolean | undefined
}

/** A page or section notice banner carrying a semantic tone, optional heading, and trailing actions. */
export function NoticeBanner({
  as: Element = 'div',
  tone = 'info',
  title,
  actions,
  className,
  children,
  ...props
}: NoticeBannerProps) {
  const structured = title !== undefined || actions !== undefined
  return (
    <Element
      {...props}
      className={[css.banner, className].filter(Boolean).join(' ')}
      data-cw-banner={tone}
    >
      {structured ? (
        <>
          <div className={css.body}>
            {title !== undefined && <strong className={css.title}>{title}</strong>}
            {children}
          </div>
          {actions !== undefined && <div className={css.actions}>{actions}</div>}
        </>
      ) : (
        children
      )}
    </Element>
  )
}
