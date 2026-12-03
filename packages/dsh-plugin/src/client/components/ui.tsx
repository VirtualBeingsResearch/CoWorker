import * as React from 'react'

export const colors = {
  bg: 'var(--dsw-alias-bg-layer-1, #15171c)',
  bgSoft: 'var(--dsw-alias-bg-layer-2, #1c1f26)',
  bgRaised: 'var(--dsw-alias-bg-layer-3, #242832)',
  label: 'var(--dsw-alias-label-primary, #e8eaed)',
  labelSecondary: 'var(--dsw-alias-label-secondary, #a8afbc)',
  border: 'var(--dsw-alias-border-l1, rgba(148, 160, 180, 0.18))',
  borderStrong: 'var(--dsw-alias-border-l2, rgba(148, 160, 180, 0.32))',
  brand: 'var(--dsw-alias-brand-primary, #6b8cff)',
  danger: 'var(--dsw-alias-state-error-primary, #ef6b73)',
  success: 'var(--dsw-alias-state-success-primary, #45c48a)',
  warning: 'var(--dsw-alias-state-warning-primary, #e5b567)',
} as const

export function Button(props: {
  children?: React.ReactNode
  onClick?: () => void
  disabled?: boolean
  primary?: boolean
  danger?: boolean
  small?: boolean
  title?: string
  type?: 'button' | 'submit'
  style?: React.CSSProperties
}): React.ReactElement {
  const {
    children,
    onClick,
    disabled,
    primary,
    danger,
    small,
    title,
    type = 'button',
    style,
  } = props
  return React.createElement(
    'button',
    {
      type,
      onClick,
      disabled,
      title,
      style: {
        appearance: 'none',
        border: `1px solid ${primary ? colors.brand : danger ? colors.danger : colors.borderStrong}`,
        background: primary ? colors.brand : danger ? 'transparent' : colors.bgRaised,
        color: primary ? '#fff' : danger ? colors.danger : colors.label,
        borderRadius: 8,
        padding: small ? '3px 8px' : '6px 12px',
        fontSize: small ? 12 : 13,
        fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        whiteSpace: 'nowrap',
        ...style,
      },
    },
    children,
  )
}

export function IconButton(props: {
  children?: React.ReactNode
  onClick?: () => void
  title?: string
  disabled?: boolean
  active?: boolean
}): React.ReactElement {
  return React.createElement(
    'button',
    {
      type: 'button',
      title: props.title,
      onClick: props.onClick,
      disabled: props.disabled,
      style: {
        appearance: 'none',
        border: 'none',
        background: props.active ? colors.bgRaised : 'transparent',
        color: props.active ? colors.label : colors.labelSecondary,
        borderRadius: 6,
        width: 26,
        height: 26,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: props.disabled ? 'not-allowed' : 'pointer',
        opacity: props.disabled ? 0.5 : 1,
      },
    },
    props.children,
  )
}

export function StatusDot(props: { status: string; title?: string }): React.ReactElement {
  const color =
    props.status === 'online' || props.status === 'running'
      ? colors.success
      : props.status === 'connecting' || props.status === 'starting'
        ? colors.warning
        : props.status === 'error'
          ? colors.danger
          : colors.labelSecondary
  return React.createElement('span', {
    title: props.title,
    style: {
      width: 8,
      height: 8,
      borderRadius: '50%',
      background: color,
      display: 'inline-block',
      flex: '0 0 auto',
    },
  })
}

export function Badge(props: {
  children?: React.ReactNode
  tone?: 'neutral' | 'brand' | 'success' | 'warning' | 'danger'
}): React.ReactElement {
  const tone = props.tone ?? 'neutral'
  const color =
    tone === 'brand'
      ? colors.brand
      : tone === 'success'
        ? colors.success
        : tone === 'warning'
          ? colors.warning
          : tone === 'danger'
            ? colors.danger
            : colors.labelSecondary
  return React.createElement(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        border: `1px solid ${color}`,
        color,
        borderRadius: 999,
        padding: '0 6px',
        fontSize: 11,
        lineHeight: '17px',
        whiteSpace: 'nowrap',
      },
    },
    props.children,
  )
}

export function Field(props: {
  label: string
  children?: React.ReactNode
  hint?: string
}): React.ReactElement {
  return React.createElement(
    'label',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        fontSize: 12,
        color: colors.labelSecondary,
      },
    },
    props.label,
    props.children,
    props.hint
      ? React.createElement('span', { style: { fontSize: 11, opacity: 0.8 } }, props.hint)
      : null,
  )
}

export const inputStyle: React.CSSProperties = {
  background: colors.bg,
  color: colors.label,
  border: `1px solid ${colors.border}`,
  borderRadius: 7,
  padding: '6px 8px',
  fontSize: 13,
  outline: 'none',
  width: '100%',
  boxSizing: 'border-box',
}

export function ErrorBanner(props: {
  message: string | null
  onRetry?: () => void
  retryLabel?: string
}): React.ReactElement | null {
  if (!props.message) return null
  return React.createElement(
    'div',
    {
      role: 'alert',
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        background: 'rgba(239, 107, 115, 0.1)',
        border: `1px solid ${colors.danger}`,
        color: colors.danger,
        borderRadius: 8,
        padding: '6px 10px',
        fontSize: 12,
      },
    },
    React.createElement('span', { style: { flex: 1 } }, props.message),
    props.onRetry
      ? React.createElement(
          Button,
          { small: true, onClick: props.onRetry },
          props.retryLabel ?? 'Retry',
        )
      : null,
  )
}

export function EmptyState(props: { children?: React.ReactNode }): React.ReactElement {
  return React.createElement(
    'div',
    {
      style: {
        padding: 24,
        textAlign: 'center',
        color: colors.labelSecondary,
        fontSize: 13,
      },
    },
    props.children,
  )
}

export function Spinner(): React.ReactElement {
  return React.createElement(
    'span',
    {
      style: {
        display: 'inline-block',
        width: 12,
        height: 12,
        borderRadius: '50%',
        border: `2px solid ${colors.border}`,
        borderTopColor: colors.brand,
        animation: 'cw-spin 0.8s linear infinite',
      },
    },
    null,
  )
}

export function StyleSheet(props: { css: string }): React.ReactElement {
  return React.createElement('style', null, props.css)
}

export const sharedCss = `
@keyframes cw-spin { to { transform: rotate(360deg); } }
@keyframes cw-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
.cw-scroll { scrollbar-width: thin; }
.cw-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.cw-scroll::-webkit-scrollbar-thumb { background: rgba(140,150,170,.25); border-radius: 8px; }
.cw-markdown p { margin: 0 0 8px; }
.cw-markdown p:last-child { margin-bottom: 0; }
.cw-markdown pre { background: rgba(0,0,0,.25); border: 1px solid rgba(140,150,170,.2); border-radius: 8px; padding: 8px 10px; overflow: auto; }
.cw-markdown code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .92em; }
.cw-markdown blockquote { margin: 0 0 8px; padding: 2px 10px; border-left: 3px solid rgba(140,150,170,.4); color: rgba(220,225,235,.75); }
.cw-markdown ul, .cw-markdown ol { margin: 0 0 8px; padding-left: 22px; }
`
