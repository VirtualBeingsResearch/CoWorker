import type { ComponentType } from 'react'

// JSON configuration is deliberately dynamic: panels read and replace fields by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>

export type AdminRequest = <T = Json>(path: string, init?: RequestInit) => Promise<T>

export type SettingsPanelProps = {
  value: Json
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  change: (key: string, value: any) => void
  apply: () => Promise<boolean>
  dirty: boolean
  saving: boolean
  request: AdminRequest
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Record<string, { configured?: boolean; last4?: string }>
}

export type SettingsPanelRegistration = {
  label: string
  component: ComponentType<SettingsPanelProps>
  /** Optional owning server plugin ID; hidden when that plugin is inactive. */
  pluginId?: string
}
