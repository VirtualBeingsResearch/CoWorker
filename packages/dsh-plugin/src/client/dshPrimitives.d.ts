/**
 * Local ambient declaration for DSH's built-in baseline client module.
 *
 * `@deepseek-ai/dsh-client-ui-primitives` is shipped as one of the eleven
 * baseline browser modules and is resolved by the DSH module loader at
 * runtime, not installed into this workspace. The signatures below are copied
 * from the package's published 0.2.2-rc.5 `lib/types/**` declarations, which is
 * the DSH version this plugin's `engines.dsh` targets. Keep them aligned when
 * bumping that engine.
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type * as React from 'react'

  /** Shared props for every product icon component. */
  export interface IconProps {
    /** Square edge in px; defaults to the glyph's own drawn size. */
    size?: number | undefined
    /** Extra class for layout placement; color rides currentColor. */
    className?: string | undefined
  }

  export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

  export const Button: React.ForwardRefExoticComponent<
    {
      variant?: ButtonVariant
      size?: 'md' | 'sm'
      icon?: React.ReactNode
      className?: string | undefined
      children?: React.ReactNode
    } & React.ButtonHTMLAttributes<HTMLButtonElement> &
      React.RefAttributes<HTMLButtonElement>
  >

  export const Input: React.ForwardRefExoticComponent<
    {
      icon?: React.ReactNode
      className?: string | undefined
    } & React.InputHTMLAttributes<HTMLInputElement> &
      React.RefAttributes<HTMLInputElement>
  >

  export function Switch(props: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
    title?: string | undefined
    className?: string | undefined
  }): React.JSX.Element

  export function Checkbox(props: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
    title?: string | undefined
    className?: string | undefined
    modalAutofocus?: boolean
  }): React.JSX.Element

  export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

  export function StateDot(props: {
    state: StateDotState
    size?: number | undefined
    className?: string | undefined
    appearance?: 'dot' | 'step'
  }): React.JSX.Element

  export type TagTone =
    'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'

  export function Tag(props: {
    tone?: TagTone
    className?: string | undefined
    children?: React.ReactNode
  }): React.JSX.Element

  export function Pill(
    props: {
      active?: boolean
      className?: string | undefined
      children?: React.ReactNode
    } & React.ButtonHTMLAttributes<HTMLButtonElement>,
  ): React.JSX.Element

  export interface MenuItem {
    id: string
    label: React.ReactNode
    disabled?: boolean
    shortcut?: {
      keys: readonly string[]
      aria?: string | undefined
    }
    icon?: React.ReactNode
    danger?: boolean
    submenu?: readonly MenuEntry[]
  }

  export interface MenuSeparator {
    type: 'separator'
    id: string
  }

  export interface MenuLabel {
    type: 'label'
    id: string
    text: string
  }

  export type MenuEntry = MenuItem | MenuSeparator | MenuLabel

  export interface MenuItemButtonProps {
    children: React.ReactNode
    shortcut?: MenuItem['shortcut']
    icon?: React.ReactNode
    current?: boolean
    disabled?: boolean
    disabledReason?: string | undefined
    danger?: boolean
    separatorBefore?: boolean
    onSelect: () => void
  }

  export function MenuItemButton(props: MenuItemButtonProps): React.JSX.Element

  export function Menu(props: {
    open: boolean
    contextual?: boolean
    isExternalTrigger?: (node: Node) => boolean
    returnFocus?: (() => HTMLElement | null) | undefined
    exiting?: 'dismiss' | 'replace' | undefined
    autoFocus?: boolean
    anchor: React.ReactNode
    items?: readonly MenuEntry[]
    submenuBackLabel?: string | undefined
    children?: React.ReactNode
    footer?: readonly MenuEntry[]
    selectedId?: string | undefined
    selectedIds?: readonly string[] | undefined
    onSelect?: (id: string) => void
    onClose: () => void
    align?: 'start' | 'end'
    side?: 'bottom' | 'top' | 'right'
    portal?: boolean
    closeOnPointerLeave?: boolean
    dense?: boolean
    compact?: boolean
    selection?: 'check' | 'fill'
    anchorRef?: React.RefObject<HTMLElement | null> | undefined
    anchorPoint?:
      | {
          readonly x: number
          readonly y: number
        }
      | undefined
    minWidthFromAnchor?: boolean
    className?: string | undefined
    listClassName?: string | undefined
  }): React.JSX.Element

  export interface MenuSurfaceProps extends React.ComponentPropsWithoutRef<'div'> {
    compact?: boolean
    phase?: 'enter' | 'dismiss' | 'replace' | undefined
  }

  export const MenuSurface: React.ForwardRefExoticComponent<
    MenuSurfaceProps & React.RefAttributes<HTMLDivElement>
  >

  export type TooltipSide = 'right' | 'left' | 'bottom' | 'top'

  export function Tooltip(props: {
    label: string | (() => string)
    shortcutKeys?: readonly string[] | undefined
    side?: TooltipSide
    align?: 'center' | 'end'
    delayMs?: number
    focusDelayMs?: number
    gap?: number
    disabled?: boolean
    portal?: boolean
    maxWidth?: number
    openOnClick?: boolean
    onlyWhenClipped?: boolean
    children: React.ReactElement
  }): React.JSX.Element

  export interface DisclosureRowProps {
    icon: React.ReactNode
    title: string
    open: boolean
    expandable: boolean
    onToggle: () => void
    running?: boolean | undefined
    expandOnRowClick?: boolean | undefined
    previewChevron?: boolean | undefined
    keepContentWhenOpen?: boolean | undefined
    collapsedContent?: React.ReactNode
    headerAccessory?: React.ReactNode
    children?: React.ReactNode
    className?: string | undefined
    rowClassName?: string | undefined
    contentClassName?: string | undefined
    contentLayoutClassName?: string | undefined
    leadingClassName?: string | undefined
    chevronClassName?: string | undefined
    titleClassName?: string | undefined
  }

  export const DisclosureRow: React.NamedExoticComponent<DisclosureRowProps>

  export interface MarkdownCodeLabels {
    copyLabel: string
    copiedLabel: string
  }

  export interface MarkdownLabels {
    code: MarkdownCodeLabels
    footnotes: string
  }

  export interface MarkdownFileMentions {
    resolve(value: string):
      | {
          open: () => void
          contextMenuProps?: Pick<
            React.HTMLAttributes<HTMLElement>,
            'onContextMenu' | 'onKeyDown' | 'tabIndex'
          >
          label: string
          title: string
        }
      | undefined
  }

  export interface MarkdownPathImages {
    resolve(value: string): string | undefined
  }

  export const MarkdownText: React.NamedExoticComponent<{
    text: string
    streaming?: boolean
    labels: MarkdownLabels
    fileMentions?: MarkdownFileMentions | undefined
    pathImages?: MarkdownPathImages | undefined
    variant?: 'body' | 'compact'
    omitHtml?: boolean
    textInteractionSource?: boolean
  }>

  export function writeClipboard(text: string): Promise<boolean>

  export const IconSettingsOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconRefreshOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconPlusOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconCloseOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconPaperclipOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconSendOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconChevronDownOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconChevronLeftOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconChevronRightOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconChevronUpOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconCopyOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconCheckOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconTrashOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconPlayOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconStopFillRegular: (props: IconProps) => React.JSX.Element
  export const IconRightUpOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconInspectOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconSlidersTwoOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconSparkleRegular: (props: IconProps) => React.JSX.Element
  export const IconUsersOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconNewChatOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconUserOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconListPenOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconWarningOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconCheckCircleOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconClockOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconShieldOutlineRegular: (props: IconProps) => React.JSX.Element
  export const IconFolderOpenOutlineRegular: (props: IconProps) => React.JSX.Element

  export type ReferenceIconKind = 'session' | 'file' | 'folder'

  export interface ReferenceIconProps extends IconProps {
    kind: ReferenceIconKind
  }

  export function ReferenceIconRegular(props: ReferenceIconProps): React.ReactNode
}
