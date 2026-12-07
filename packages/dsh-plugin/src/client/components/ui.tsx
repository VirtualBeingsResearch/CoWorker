import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Button as DshButton,
  Checkbox as DshCheckbox,
  DisclosureRow as DshDisclosureRow,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  IconSlidersTwoOutlineRegular,
  Input as DshInput,
  Menu as DshMenu,
  MenuItemButton as DshMenuItemButton,
  StateDot as DshStateDot,
  Switch as DshSwitch,
  Tag as DshTag,
  Tooltip as DshTooltip,
  writeClipboard,
  type ButtonVariant,
  type StateDotState,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'

/**
 * DSH design-token aliases used by the Coworker surfaces.
 *
 * Every fallback matches DSH Light; the CSS variables resolve to the active
 * Light or Dark palette, so the plugin follows the host theme without a second
 * stylesheet. Keep the `var(...)` names aligned with
 * `@deepseek-ai/dsh-client-ui-theme`; `--dsw-alias-state-warn-primary` is the
 * warning token (not the old dark-only `-warning-` spelling).
 */
export const colors = {
  bg: 'var(--dsw-alias-bg-base, #ffffff)',
  sidebarBg: 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1, #f7f8fa))',
  bgSoft: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
  bgCard: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7))',
  bgRaised: 'var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-2, #eef0f4))',
  bgHover: 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08))',
  navHover:
    'var(--dsw-specific-sidebar-nav-item-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)))',
  navActive:
    'var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)))',
  label: 'var(--dsw-alias-label-primary, #1f2329)',
  labelSecondary: 'var(--dsw-alias-label-secondary, #646a73)',
  labelTertiary: 'var(--dsw-alias-label-tertiary, #8f959e)',
  border: 'var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16))',
  borderStrong: 'var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24))',
  cardStroke:
    'var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)))',
  brand: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe))',
  brandHover: 'var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #3b58e8))',
  brandFg: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
  danger: 'var(--dsw-alias-state-error-primary, #e5484d)',
  success: 'var(--dsw-alias-state-success-primary, #2da44e)',
  warning: 'var(--dsw-alias-state-warn-primary, #d97706)',
} as const

export const radii = {
  sm: 'var(--dsw-radius-sm, 8px)',
  md: 'var(--dsw-radius-md, 12px)',
  lg: 'var(--dsw-radius-lg, 16px)',
} as const

/** Copy text through DSH's clipboard primitive, with the native API as a fallback. */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (await writeClipboard(value)) return true
  } catch {
    // Fall through to the direct Clipboard API below.
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      return false
    }
  }
  return false
}

/** Crisp 14px bell aligned with DSH's 1.5px currentColor icon set. */
export function BellIcon(props: { size?: number; className?: string }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4.25 6.75a3.75 3.75 0 0 1 7.5 0c0 2.6 1 3.75 1 3.75h-9.5s1-1.15 1-3.75Z" />
      <path d="M6.5 13a1.6 1.6 0 0 0 3 0" />
    </svg>
  )
}

/** The same bell with a diagonal slash, used for muted channels. */
export function BellOffIcon(props: { size?: number; className?: string }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6.35 3.35A3.75 3.75 0 0 1 11.75 6.75c0 2.6 1 3.75 1 3.75h-4.05" />
      <path d="M4.25 6.75c0 2.6-1 3.75-1 3.75h5.1" />
      <path d="M6.5 13a1.6 1.6 0 0 0 3 0" />
      <path d="M2.25 2.25l11.5 11.5" />
    </svg>
  )
}

export type IconProps = { size?: number; className?: string }

/** Shared 14px 1.5px currentColor SVG shell for the Coworker icon set. */
function StrokeIcon(props: IconProps & { children: React.ReactNode }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      {props.children}
    </svg>
  )
}

export function SearchIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="M10.15 10.15 13.5 13.5" />
    </StrokeIcon>
  )
}

export function BoardIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <rect x="3" y="2.75" width="10" height="10.75" rx="1.5" />
      <path d="M5.75 1.75h4.5v2h-4.5z" />
      <path d="M5.5 7h5M5.5 9.75h3.5" />
    </StrokeIcon>
  )
}

export function ThreadIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M13.5 9.25a2 2 0 0 1-2 2H6.5L3 13.75v-8.5a2 2 0 0 1 2-2h6.5a2 2 0 0 1 2 2Z" />
      <path d="M5.75 6.25h4.5M5.75 8.25h2.75" />
    </StrokeIcon>
  )
}

export function PinIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M9.25 1.75 14.25 6.75l-2.1 1.2-2.2 2.2-.45 2.85-4.5-4.5 2.85-.45 2.2-2.2Z" />
      <path d="M6.25 9.75 1.75 14.25" />
    </StrokeIcon>
  )
}

export function ReplyIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M6.5 3.5 2.5 7.5l4 4" />
      <path d="M2.5 7.5h5.25a5 5 0 0 1 5 5v.75" />
    </StrokeIcon>
  )
}

export function ForwardIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="m9.5 3.5 4 4-4 4" />
      <path d="M13.5 7.5H8.25a5 5 0 0 0-5 5v.75" />
    </StrokeIcon>
  )
}

export function SmileIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M5.75 9.25c.65.9 1.4 1.35 2.25 1.35s1.6-.45 2.25-1.35" />
      <path d="M6 6.25h.01M10 6.25h.01" strokeWidth={2} />
    </StrokeIcon>
  )
}

export function DownloadIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M8 2.5v7.5" />
      <path d="m5 7 3 3 3-3" />
      <path d="M3 12.5v1h10v-1" />
    </StrokeIcon>
  )
}

export function ChannelIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M6 2.5 4.5 13.5M11 2.5 9.5 13.5" />
      <path d="M2.5 6h11M2 10h11" />
    </StrokeIcon>
  )
}

/** Mic glyph used to distinguish `voice` rooms in room lists. */
export function VoiceIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <rect x="6" y="1.75" width="4" height="7.5" rx="2" />
      <path d="M3.75 7.25a4.25 4.25 0 0 0 8.5 0" />
      <path d="M8 11.5v2.75M5.75 14.25h4.5" />
    </StrokeIcon>
  )
}

export function SpaceIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M1.75 4.5A1.75 1.75 0 0 1 3.5 2.75h2.6l1.5 1.5h4.9a1.75 1.75 0 0 1 1.75 1.75v5.5a1.75 1.75 0 0 1-1.75 1.75h-9A1.75 1.75 0 0 1 1.75 11.5Z" />
    </StrokeIcon>
  )
}

export function EyeIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M1.5 8s2.5-4 6.5-4 6.5 4 6.5 4-2.5 4-6.5 4S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
    </StrokeIcon>
  )
}

/** Network/nodes glyph for cross-node federation surfaces. */
export function NetworkIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <circle cx="8" cy="3" r="1.75" />
      <circle cx="3" cy="12" r="1.75" />
      <circle cx="13" cy="12" r="1.75" />
      <path d="M6.7 4.4 4.1 10.4M9.3 4.4l2.6 6M4.75 12h6.5" />
    </StrokeIcon>
  )
}

/** Link glyph used by F2F pairing actions. */
export function LinkIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M6.4 9.6 9.6 6.4" />
      <path d="M7.1 4.4 8.5 3a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
      <path d="M8.9 11.6 7.5 13a2.6 2.6 0 0 1-3.7-3.7l1.4-1.4" />
    </StrokeIcon>
  )
}

/** Key glyph for the human identity card. */
export function KeyIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <circle cx="5.25" cy="8" r="2.75" />
      <path d="M8 8h6M11.5 8v2.25M13.25 8v1.75" />
    </StrokeIcon>
  )
}

/** Shield-check glyph for cryptographic/trust summaries. */
export function ShieldCheckIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M8 1.75 13 3.6v4.15c0 3-2.1 5.5-5 6.5-2.9-1-5-3.5-5-6.5V3.6Z" />
      <path d="m5.75 7.9 1.6 1.6 2.9-3.1" />
    </StrokeIcon>
  )
}

export function EditIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="m11.25 2.25 2.5 2.5L6.25 12.25l-3 .75.75-3Z" />
      <path d="m9.5 4.5 2 2" />
    </StrokeIcon>
  )
}

/** Open-book glyph used for the always-accessible Getting Started Guide. */
export function GuideIcon(props: IconProps): React.ReactElement {
  return (
    <StrokeIcon {...props}>
      <path d="M2 3.25h4.25A1.75 1.75 0 0 1 8 5v8.25a1.5 1.5 0 0 0-1.5-1.5H2Z" />
      <path d="M14 3.25H9.75A1.75 1.75 0 0 0 8 5v8.25a1.5 1.5 0 0 1 1.5-1.5H14Z" />
    </StrokeIcon>
  )
}

export type ButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & {
  primary?: boolean
  danger?: boolean
  small?: boolean
  variant?: ButtonVariant
  icon?: React.ReactNode
  className?: string
}

/** DSH-native button: `primary`/`danger` and `small` map onto the primitive's variants. */
export function Button({
  primary,
  danger,
  small,
  variant,
  className,
  icon,
  ...rest
}: ButtonProps): React.ReactElement {
  const resolved: ButtonVariant = variant ?? (primary ? 'primary' : 'outline')
  return (
    <DshButton
      {...rest}
      variant={resolved}
      size={small ? 'sm' : 'md'}
      icon={icon}
      className={[danger ? 'cw-button-danger' : '', className ?? ''].filter(Boolean).join(' ')}
    />
  )
}

export function IconButton(props: {
  children?: React.ReactNode
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  title: string
  disabled?: boolean
  active?: boolean
  danger?: boolean
  className?: string
}): React.ReactElement {
  return (
    <DshTooltip label={props.title} side="bottom" portal>
      <DshButton
        type="button"
        variant="ghost"
        size="sm"
        aria-label={props.title}
        disabled={props.disabled}
        onClick={props.onClick}
        className={[
          'cw-icon-button',
          props.active ? 'is-active' : '',
          props.danger ? 'cw-button-danger' : '',
          props.className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {props.children}
      </DshButton>
    </DshTooltip>
  )
}

export type TextInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'className'> & {
  invalid?: boolean
  icon?: React.ReactNode
  className?: string
}

/** DSH-native single-line input with an optional invalid (error) treatment. */
export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { invalid, icon, className, ...rest },
  ref,
) {
  return (
    <DshInput
      {...rest}
      ref={ref}
      icon={icon}
      aria-invalid={invalid || undefined}
      className={['cw-text-input', invalid ? 'is-invalid' : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
    />
  )
})

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

/**
 * DSH-native settings dropdown: a DSH button trigger plus a portaled
 * `Menu`/`MenuItemButton` list, so it never clips inside a settings card or
 * modal. The data-row checkmark, keyboard walk, Escape/Tab dismissal, and
 * focus return all come from the primitive.
 */
export function Select(props: {
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  ariaLabel?: string
  size?: 'md' | 'sm'
  align?: 'start' | 'end'
  className?: string
  style?: React.CSSProperties
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const selected = props.options.find((option) => option.value === props.value)
  const label = selected?.label ?? props.placeholder ?? props.value
  const size = props.size ?? 'md'
  React.useEffect(() => {
    if (props.disabled) setOpen(false)
  }, [props.disabled])
  return (
    <DshMenu
      open={open && !props.disabled}
      onClose={() => setOpen(false)}
      align={props.align ?? 'end'}
      portal
      minWidthFromAnchor
      className="cw-select"
      anchor={
        <DshButton
          type="button"
          variant="ghost"
          size={size}
          disabled={props.disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={props.ariaLabel}
          className={[
            'cw-select-trigger',
            size === 'sm' ? 'cw-select-trigger-sm' : '',
            props.className ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={props.style}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (
              !open &&
              (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter')
            ) {
              event.preventDefault()
              setOpen(true)
            }
          }}
        >
          <span className="cw-select-label">{label}</span>
          <IconChevronDownOutlineRegular size={12} className="cw-select-chevron" />
        </DshButton>
      }
    >
      {props.options.map((option) => (
        <DshMenuItemButton
          key={option.value}
          disabled={option.disabled}
          current={option.value === props.value}
          onSelect={() => {
            setOpen(false)
            if (option.value !== props.value) props.onChange(option.value)
          }}
        >
          <span className="cw-select-option">
            <span className="cw-select-option-label">{option.label}</span>
            {option.value === props.value ? (
              <IconCheckOutlineRegular size={14} className="cw-select-check" />
            ) : null}
          </span>
        </DshMenuItemButton>
      ))}
    </DshMenu>
  )
}

/** DSH-native boolean toggle, usable directly in custom rows. */
export function ToggleSwitch(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <DshSwitch
      checked={props.checked}
      onChange={props.onChange}
      label={props.label}
      disabled={props.disabled}
      title={props.title}
      className={props.className}
    />
  )
}

/** DSH Settings-style row: title and description on the left, switch on the right. */
export function SwitchRow(props: {
  label: string
  description?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  title?: string
  bordered?: boolean
  compact?: boolean
  className?: string
}): React.ReactElement {
  return (
    <div
      className={[
        'cw-settings-row',
        props.bordered === false ? '' : 'is-bordered',
        props.compact ? 'is-compact' : '',
        props.className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="cw-settings-row-text">
        <div className="cw-settings-row-title">{props.label}</div>
        {props.description ? <div className="cw-settings-row-desc">{props.description}</div> : null}
      </div>
      <ToggleSwitch
        checked={props.checked}
        onChange={props.onChange}
        label={props.label}
        disabled={props.disabled}
        title={props.title}
      />
    </div>
  )
}

/** Labeled switch with an optional description, used by room settings. */
export function SwitchControl(props: {
  label: string
  description?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <SwitchRow
      label={props.label}
      {...(props.description ? { description: props.description } : {})}
      checked={props.checked}
      onChange={props.onChange}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.title ? { title: props.title } : {})}
      {...(props.className ? { className: props.className } : {})}
      compact
    />
  )
}

/** DSH-native labeled checkbox for consent-style form choices. */
export function CheckboxControl(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <DshCheckbox
      checked={props.checked}
      onChange={props.onChange}
      label={props.label}
      disabled={props.disabled}
      title={props.title}
      className={props.className}
    />
  )
}

function dotState(status: string): StateDotState {
  switch (status) {
    case 'online':
    case 'running':
      return 'done'
    case 'connecting':
    case 'starting':
    case 'thinking':
      return 'ongoing'
    case 'warning':
      return 'warning'
    case 'error':
      return 'error'
    default:
      return 'idle'
  }
}

/** DSH `StateDot` wrapper that keeps the accessible status title at the call site. */
export function StatusDot(props: { status: string; title?: string }): React.ReactElement {
  return (
    <span
      className="cw-status-dot"
      title={props.title}
      role={props.title ? 'img' : undefined}
      aria-label={props.title}
    >
      <DshStateDot state={dotState(props.status)} size={8} />
    </span>
  )
}

const tagTones: Record<'neutral' | 'brand' | 'success' | 'warning' | 'danger', TagTone> = {
  neutral: 'neutral',
  brand: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
}

/** DSH `Tag` with the Coworker surface's small semantic tone vocabulary. */
export function Badge(props: {
  children?: React.ReactNode
  tone?: 'neutral' | 'brand' | 'success' | 'warning' | 'danger'
  className?: string
}): React.ReactElement {
  return (
    <DshTag tone={tagTones[props.tone ?? 'neutral']} className={props.className}>
      {props.children}
    </DshTag>
  )
}

export function Field(props: {
  label: string
  children?: React.ReactNode
  hint?: string
}): React.ReactElement {
  return (
    <label className="cw-field">
      <span className="cw-field-label">{props.label}</span>
      {props.children}
      {props.hint ? <span className="cw-field-hint">{props.hint}</span> : null}
    </label>
  )
}

/**
 * DSH-native disclosure. `card` builds a settings-card header with DSH
 * `Button` and chevrons; `row` uses the same 24px `DisclosureRow` process row
 * DSH uses for expandable detail. Neither relies on the browser's native
 * disclosure element.
 */
export function CollapsibleSection(props: {
  title: string
  description?: string
  icon?: React.ReactNode
  children?: React.ReactNode
  defaultOpen?: boolean
  variant?: 'card' | 'row'
  plain?: boolean
  className?: string
}): React.ReactElement {
  const [open, setOpen] = React.useState(props.defaultOpen ?? false)
  const contentId = React.useId()
  if (props.variant === 'row') {
    return (
      <DshDisclosureRow
        icon={props.icon ?? <IconSlidersTwoOutlineRegular size={16} />}
        title={props.title}
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((value) => !value)}
        {...(props.description
          ? { collapsedContent: <span className="cw-disclosure-desc">{props.description}</span> }
          : {})}
        className={props.className}
      >
        <div className="cw-disclosure-content" id={contentId}>
          {props.children}
        </div>
      </DshDisclosureRow>
    )
  }
  return (
    <section
      className={['cw-collapsible', props.plain ? 'is-plain' : '', props.className ?? '']
        .filter(Boolean)
        .join(' ')}
    >
      <DshButton
        type="button"
        variant="ghost"
        className="cw-collapsible-header"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="cw-collapsible-icon">
          {props.icon ?? <IconSlidersTwoOutlineRegular size={16} />}
        </span>
        <span className="cw-collapsible-text">
          <span className="cw-collapsible-title">{props.title}</span>
          {props.description ? (
            <span className="cw-collapsible-desc">{props.description}</span>
          ) : null}
        </span>
        {open ? (
          <IconChevronDownOutlineRegular size={14} className="cw-collapsible-chevron" />
        ) : (
          <IconChevronRightOutlineRegular size={14} className="cw-collapsible-chevron" />
        )}
      </DshButton>
      {open ? (
        <div className="cw-collapsible-body" id={contentId}>
          {props.children}
        </div>
      ) : null}
    </section>
  )
}

export function ErrorBanner(props: {
  message: string | null
  onRetry?: () => void
  retryLabel?: string
}): React.ReactElement | null {
  if (!props.message) return null
  return (
    <div role="alert" className="cw-error-banner">
      <span className="cw-error-banner-message">{props.message}</span>
      {props.onRetry ? (
        <Button
          small
          onClick={props.onRetry}
          icon={<IconRefreshOutlineRegular size={14} />}
          className="cw-error-banner-retry"
        >
          {props.retryLabel ?? 'Retry'}
        </Button>
      ) : null}
    </div>
  )
}

export function EmptyState(props: { children?: React.ReactNode }): React.ReactElement {
  return <div className="cw-empty-state">{props.children}</div>
}

export function Spinner(): React.ReactElement {
  return <DshStateDot state="ongoing" size={14} />
}

/**
 * Centered dialog over a dimmed overlay, portaled to `document.body` so host
 * layout transforms can never clip it. Escape and overlay clicks dismiss via
 * `onClose`; pass `busy` to freeze dismissal while a request is in flight.
 */
export function Modal(props: {
  title: string
  closeLabel: string
  onClose: () => void
  children?: React.ReactNode
  width?: number
  busy?: boolean
}): React.ReactElement {
  const cardRef = React.useRef<HTMLDivElement>(null)
  const close = React.useCallback(() => {
    if (!props.busy) props.onClose()
  }, [props.busy, props.onClose])
  React.useEffect(() => {
    cardRef.current?.focus()
  }, [])
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        close()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [close])
  return createPortal(
    <div
      className="cw-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        ref={cardRef}
        className="cw-modal"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        tabIndex={-1}
        style={props.width ? { width: props.width } : undefined}
      >
        <header className="cw-modal-header">
          <strong className="cw-modal-title">{props.title}</strong>
          <IconButton title={props.closeLabel} onClick={props.onClose} disabled={props.busy}>
            <IconCloseOutlineRegular size={13} />
          </IconButton>
        </header>
        {props.children}
      </div>
    </div>,
    document.body,
  )
}

export function StyleSheet(props: { css: string }): React.ReactElement {
  return <style>{props.css}</style>
}

export const sharedCss = `
@keyframes cw-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

.cw-scroll { scrollbar-width: thin; scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)) transparent; }
.cw-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.cw-scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)); border-radius: 8px; }
.cw-scroll::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, rgba(128, 128, 128, 0.4)); }

.cw-button-danger.cw-button-danger {
  --dsh-button-outline-color: var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.cw-button-danger.cw-button-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08));
}

.cw-icon-button.cw-icon-button {
  width: 28px;
  min-width: 28px;
  padding: 0;
  flex: 0 0 auto;
  color: var(--dsw-alias-label-secondary);
}
.cw-icon-button.cw-icon-button:hover:not(:disabled),
.cw-icon-button.cw-icon-button.is-active {
  color: var(--dsw-alias-label-primary);
}

.cw-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.cw-field-label { font-weight: 500; }
.cw-field-hint {
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}

.cw-text-input.cw-text-input {
  display: flex;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}
.cw-text-input.cw-text-input > input { width: 100%; }
.cw-text-input.cw-text-input.is-invalid { border-color: var(--dsw-alias-state-error-primary, #e5484d); }
.cw-text-input.cw-text-input.is-invalid:focus-within { border-color: var(--dsw-alias-state-error-primary, #e5484d); }

.cw-select.cw-select {
  display: flex;
  width: 100%;
  min-width: 0;
}
.cw-select-trigger.cw-select-trigger {
  width: 100%;
  min-width: 0;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  text-align: left;
}
.cw-select-trigger.cw-select-trigger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.cw-select-trigger.cw-select-trigger-sm.cw-select-trigger-sm {
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
}
.cw-select-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-select-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-select-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
.cw-select-option-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-select-check { flex: none; color: var(--dsw-alias-label-primary); }

.cw-settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 16px 0;
  min-width: 0;
}
.cw-settings-row.is-bordered { border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.cw-settings-row.is-bordered:last-child { border-bottom: none; }
.cw-settings-row.is-compact { padding: 4px 0; }
.cw-settings-row-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
  padding-right: 24px;
}
.cw-settings-row-title {
  font-size: 14px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.cw-settings-row-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.cw-collapsible {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7));
  box-sizing: border-box;
  overflow: hidden;
}
.cw-collapsible.is-plain {
  border: none;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  background: transparent;
}
.cw-collapsible-header.cw-collapsible-header {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  height: auto;
  min-height: 44px;
  padding: 8px 12px;
  border-radius: 0;
  color: var(--dsw-alias-label-primary);
  text-align: left;
}
.cw-collapsible.is-plain .cw-collapsible-header.cw-collapsible-header {
  min-height: 36px;
  padding: 4px 0;
}
.cw-collapsible-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
}
.cw-collapsible-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.cw-collapsible-title {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
}
.cw-collapsible-desc {
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}
.cw-collapsible-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-collapsible-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 12px 12px;
}
.cw-collapsible.is-plain .cw-collapsible-body { padding: 0 0 4px; }
.cw-disclosure-desc { margin-left: 6px; font-size: 11px; color: var(--dsw-alias-label-caption); }
.cw-disclosure-content { padding: 4px 0 6px 22px; }

.cw-status-dot {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 10px;
  height: 10px;
}

.cw-error-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08));
  border: 0.5px solid var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
  border-radius: var(--dsw-radius-sm);
  padding: 6px 10px;
  font-size: 12px;
  line-height: 18px;
}
.cw-error-banner-message { flex: 1; min-width: 0; }
.cw-error-banner-retry.cw-error-banner-retry {
  --dsh-button-outline-color: var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
}

.cw-empty-state {
  padding: 24px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.6;
}

.cw-nav-row.cw-nav-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  height: auto;
  min-height: 36px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 22px;
  text-align: left;
}
.cw-nav-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  color: var(--dsw-alias-label-secondary);
}
.cw-nav-row.cw-nav-row:hover:not(:disabled) {
  background: var(--dsw-specific-sidebar-nav-item-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)));
}
.cw-nav-row.cw-nav-row.is-active.is-active {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)));
}

.cw-mention-option.cw-mention-option {
  justify-content: flex-start;
  width: 100%;
  height: auto;
  padding: 4px 6px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
  text-align: left;
}

.cw-card {
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7));
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md);
  padding: 12px;
  box-sizing: border-box;
}

.cw-composer {
  width: 100%;
  max-width: 820px;
  box-sizing: border-box;
  margin: 0 auto;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-shadow: var(--dsw-elevation-soft, 0 4px 16px rgba(0, 0, 0, 0.03));
  overflow: hidden;
}
.cw-composer textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
  min-height: 54px;
  max-height: 220px;
  padding: 12px 14px 0;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, #1f2329);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 24px;
}
.cw-composer textarea::placeholder { color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary, #8f959e)); }

.cw-right-drawer {
  width: 320px;
  flex: 0 0 320px;
  border-left: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.cw-right-drawer-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  flex: 0 0 auto;
}
.cw-right-drawer-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-right-drawer-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
}

.cw-tag-gap.cw-tag-gap { gap: 4px; }
.cw-attachment-remove.cw-attachment-remove {
  width: 18px;
  min-width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 999px;
}

/* --- Phase 1B message affordances --------------------------------------- */

.cw-message-row {
  position: relative;
  border-radius: var(--dsw-radius-md, 12px);
  transition: background-color .12s ease;
}
.cw-message-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.05)); }

/* Hover-only toolbar: zero resting visual noise, keyboard accessible. */
.cw-message-actions {
  position: absolute;
  top: -12px;
  right: 8px;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 2px 3px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: 999px;
  background: var(--dsw-alias-bg-base, #ffffff);
  box-shadow: var(--dsw-elevation-soft, 0 4px 14px rgba(0, 0, 0, 0.08));
  opacity: 0;
  pointer-events: none;
  transform: translateY(2px);
  transition: opacity .12s ease, transform .12s ease;
}
.cw-message-row:hover > .cw-message-actions,
.cw-message-row:focus-within > .cw-message-actions {
  opacity: 1;
  pointer-events: auto;
  transform: none;
}
.cw-message-actions .cw-icon-button.cw-icon-button {
  width: 24px;
  min-width: 24px;
  height: 24px;
  font-size: 13px;
}
.cw-quick-emoji.cw-quick-emoji {
  width: 26px;
  min-width: 26px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
}
.cw-quick-emoji.cw-quick-emoji:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }

.cw-reactions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.cw-reaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-height: 20px;
  padding: 0 7px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  color: var(--dsw-alias-label-secondary, #646a73);
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
}
.cw-reaction-pill:hover { border-color: var(--dsw-alias-border-l3, rgba(128,128,128,.3)); }
.cw-reaction-pill.is-active {
  border-color: var(--dsw-alias-button-primary-fill, #4d6bfe);
  background: var(--dsw-alias-interactive-bg-hover, rgba(77, 107, 254, 0.1));
  color: var(--dsw-alias-button-primary-fill, #4d6bfe);
}

.cw-thread-bar {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
  padding: 2px 9px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-button-primary-fill, #4d6bfe);
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
}
.cw-thread-bar:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(77, 107, 254, 0.08)); }

.cw-announcement-bar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  padding: 6px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary, #1f2329);
}
.cw-announcement-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-announcement-body { padding-top: 4px; }
.cw-announcement-meta {
  margin-top: 4px;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary, #8f959e);
}

.cw-file-card {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 360px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-sizing: border-box;
}
.cw-file-card-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.cw-file-card-meta { font-size: 10px; color: var(--dsw-alias-label-tertiary); }

.cw-sticker-img {
  display: block;
  max-width: 140px;
  max-height: 140px;
  border: none;
  background: transparent;
  object-fit: contain;
}
.cw-inline-media {
  display: block;
  max-width: 260px;
  max-height: 220px;
  border-radius: var(--dsw-radius-md, 12px);
  object-fit: cover;
  cursor: zoom-in;
  border: 0.5px solid var(--dsw-alias-border-l2);
}

.cw-quota-bar {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  overflow: hidden;
}
.cw-quota-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-button-primary-fill, #4d6bfe);
  transition: width .2s ease;
}
.cw-quota-bar-fill.is-warning { background: var(--dsw-alias-state-warn-primary, #d97706); }

.cw-message-reply {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-width: 520px;
  margin-bottom: 4px;
  padding: 3px 8px;
  border-left: 2px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3));
  border-radius: 4px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.06));
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  text-align: left;
}
.cw-message-reply:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
.cw-forward-card {
  margin-bottom: 5px;
  padding: 6px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 11px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
}
.cw-read-receipts {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  cursor: pointer;
  border: none;
  background: transparent;
  padding: 0;
}
.cw-read-receipts:hover { color: var(--dsw-alias-label-secondary); }
.cw-edited-pill {
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  cursor: pointer;
}
.cw-edit-history {
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 11px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
}
.cw-emoji-grid {
  display: grid;
  grid-template-columns: repeat(6, 32px);
  gap: 2px;
  padding: 4px;
}
.cw-emoji-cell.cw-emoji-cell {
  width: 32px;
  min-width: 32px;
  height: 30px;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: 6px;
  font-size: 17px;
  line-height: 30px;
  cursor: pointer;
}
.cw-emoji-cell.cw-emoji-cell:hover { background: var(--dsw-alias-interactive-bg-hover); }
.cw-sticker-grid {
  display: grid;
  grid-template-columns: repeat(3, 64px);
  gap: 6px;
  padding: 6px;
}
.cw-sticker-cell {
  position: relative;
  width: 64px;
  height: 64px;
  padding: 2px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
}
.cw-sticker-cell img { width: 100%; height: 100%; object-fit: contain; }
.cw-sticker-remove {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 16px;
  height: 16px;
  min-width: 16px;
  padding: 0;
  border-radius: 999px;
}
.cw-typing-bar {
  max-width: 820px;
  margin: 0 auto;
  padding: 0 24px 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.cw-archive-banner {
  margin: 8px 16px 0;
  padding: 7px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}

.cw-federation-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.cw-federation-banner-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cw-federation-banner-text {
  flex: 1;
  min-width: 160px;
  color: var(--dsw-alias-label-secondary);
}
.cw-federation-nodes {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.cw-invite-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  margin: 2px 0;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-sizing: border-box;
}
.cw-invite-card-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-invite-card-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-invite-card-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.cw-migration-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 16px 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-state-warn-primary, #d97706);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-interactive-bg-hover-warning, rgba(217, 119, 6, 0.06));
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
}
.cw-migration-banner-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cw-migration-banner-text {
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.cw-migration-wizard {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cw-migration-mapping-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cw-migration-mapping-arrow {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}
.cw-migration-stats {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.cw-migration-room {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
}
.cw-migration-room-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cw-migration-room-name {
  flex: 1;
  min-width: 120px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-migration-member-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.cw-migration-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cw-migration-notice {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.cw-migration-progress {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.cw-migration-receipt {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

.cw-member-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 4px;
}
.cw-member-group-label {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.3px;
  color: var(--dsw-alias-label-secondary);
  text-transform: uppercase;
}

.cw-dm-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
}
.cw-dm-composer-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.cw-peer-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-sizing: border-box;
}
.cw-peer-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.cw-peer-row:last-child { border-bottom: none; }
.cw-peer-row-main {
  flex: 1;
  min-width: 140px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cw-peer-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.cw-peer-meta {
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.cw-peer-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.cw-identity-id {
  font-family: var(--dsw-font-family-mono, ui-monospace, monospace);
  font-size: 12px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
}
.cw-pairing-bundle {
  width: 100%;
  box-sizing: border-box;
  max-height: 120px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-family-mono, ui-monospace, monospace);
  font-size: 10px;
  line-height: 16px;
  resize: vertical;
  overflow: auto;
}

.cw-guide-page {
  max-width: 820px;
  width: 100%;
  margin: 0 auto;
  padding: 20px 24px 32px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cw-guide-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.cw-guide-section-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
.cw-guide-section-subtitle {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
}
.cw-guide-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 10px;
}
.cw-guide-concept-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-sizing: border-box;
}
.cw-guide-concept-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-guide-concept-icon {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-bg-layer-2, #eef0f4);
  color: var(--dsw-alias-brand-primary, #4d6bfe);
  flex: 0 0 auto;
}
.cw-guide-concept-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cw-guide-concept-item {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.cw-guide-concept-item strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.cw-guide-checklist-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base, #ffffff);
  flex-wrap: wrap;
}
.cw-guide-checklist-item.is-done {
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  opacity: 0.85;
}
.cw-guide-step-dot {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 1.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  box-sizing: border-box;
}
.cw-guide-step-pills {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cw-guide-step-pill {
  height: 4px;
  flex: 1;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
}
.cw-guide-step-pill.is-active {
  background: var(--dsw-alias-brand-primary, #4d6bfe);
}
.cw-empty-quick-card {
  margin: 14px auto 0;
  max-width: 560px;
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-sizing: border-box;
}
.cw-empty-quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.cw-composer-typing {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.cw-channel-card {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  padding: 10px 12px;
  margin-bottom: 10px;
}
.cw-channel-card .cw-message-actions { top: -6px; }
.cw-channel-comments { margin-top: 2px; }
.cw-channel-note {
  margin: 0;
  padding: 7px 12px;
  border: 0.5px dashed var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  text-align: center;
}
.cw-message-speaker {
  border: none;
  background: transparent;
  padding: 0;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  font-weight: 600;
  line-height: inherit;
  cursor: pointer;
  text-align: left;
}
.cw-message-speaker:hover { text-decoration: underline; }
.cw-profile-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cw-profile-name { font-size: 14px; line-height: 20px; }
.cw-profile-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.cw-profile-e2ee {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-state-success-primary, #2da44e);
}
.cw-receipt-columns {
  display: flex;
  gap: 14px;
}
.cw-receipt-column {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cw-receipt-name {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-boot {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
}
.cw-empty-home {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0 auto;
  max-width: 560px;
  width: 100%;
}
.cw-dm-e2ee {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-state-success-primary, #2da44e);
}

/* --- Modal dialogs ------------------------------------------------------- */

.cw-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.4);
}
.cw-modal {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 420px;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 96px);
  overflow: auto;
  padding: 16px 18px 18px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-base, #ffffff);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.18);
  box-sizing: border-box;
  outline: none;
}
.cw-modal-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
.cw-modal-title {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-modal-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cw-modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

/* --- Sidebar rows --------------------------------------------------------- */

.cw-rail-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 0 6px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
}
.cw-rail-tool {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  font: inherit;
}
.cw-rail-tool:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)); }
.cw-rail-tool.is-active {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)));
  color: var(--dsw-alias-label-primary);
}
.cw-rail-tool-icon { display: inline-flex; align-items: center; justify-content: center; }
.cw-rail-tool-badge {
  position: absolute;
  top: -3px;
  right: -3px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--dsw-alias-state-error-primary, #ef6b73);
  color: #fff;
  font-size: 9px;
  line-height: 14px;
  font-weight: 700;
  text-align: center;
  box-sizing: border-box;
}
.cw-rail-spacer { flex: 1; }
.cw-rail-spaces { display: flex; flex-direction: column; gap: 4px; padding-bottom: 2px; }

.cw-sidebar-heading {
  padding: 2px 6px 0;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  color: var(--dsw-alias-label-tertiary);
}
.cw-sidebar-row {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.cw-sidebar-row .cw-nav-row.cw-nav-row {
  flex: 1;
  min-width: 0;
  padding: 0 8px;
  gap: 6px;
}
.cw-sidebar-row-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-sidebar-kind { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-sidebar-unreachable {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1.5px solid var(--dsw-alias-label-tertiary, #8f959e);
  opacity: 0.7;
  box-sizing: border-box;
}
.cw-sidebar-muted { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-sidebar-row-menu.cw-icon-button.cw-icon-button {
  width: 24px;
  min-width: 24px;
  height: 26px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.cw-sidebar-row:hover .cw-sidebar-row-menu.cw-icon-button.cw-icon-button,
.cw-sidebar-row:focus-within .cw-sidebar-row-menu.cw-icon-button.cw-icon-button,
.cw-sidebar-row .cw-sidebar-row-menu.cw-icon-button.cw-icon-button.is-active {
  opacity: 1;
  pointer-events: auto;
}

/* --- Chat header ----------------------------------------------------------- */

.cw-chat-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  flex: 0 0 auto;
}
.cw-chat-header-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-chat-header-meta {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.cw-chat-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: wrap;
  margin-left: auto;
}

/* --- Composer --------------------------------------------------------------- */

.cw-composer-quote {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px 4px 8px;
  border-left: 2px solid var(--dsw-alias-button-primary-fill, #4d6bfe);
  border-radius: 6px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.cw-composer-quote-label {
  flex: none;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-composer-quote-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-composer-mentions,
.cw-composer-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.cw-composer-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cw-composer-spacer { flex: 1; min-width: 8px; }
.cw-composer-status {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}

/* --- Message rows ------------------------------------------------------------ */

.cw-message-row { display: flex; flex-direction: column; gap: 3px; padding: 5px 8px; }
.cw-message-files {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.cw-file-card.cw-file-card-button {
  cursor: pointer;
  font-family: inherit;
  text-align: left;
}
.cw-file-card.cw-file-card-button:disabled { cursor: default; opacity: 0.7; }
.cw-file-card-open { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-message-edit {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cw-message-edit .cw-text-input.cw-text-input { flex: 1; width: auto; }
.cw-message-error {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.cw-receipt-summary {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}

/* --- Direct-message pane ------------------------------------------------------ */

.cw-dm-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.cw-dm-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  flex: 0 0 auto;
}
.cw-dm-header-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-dm-messages {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
}
.cw-dm-bubble {
  max-width: min(70%, 480px);
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  align-self: flex-start;
}
.cw-dm-bubble.is-outgoing {
  align-self: flex-end;
  background: var(--dsw-alias-button-primary-fill, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.cw-dm-composer { margin-top: auto; }
`
