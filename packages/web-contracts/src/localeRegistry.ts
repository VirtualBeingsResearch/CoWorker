import type { WebLocaleBundle } from './tokens.js'

export interface LocaleRegistry {
  readonly get: (namespace: string) => WebLocaleBundle | undefined
  readonly add: (namespace: string, bundle: WebLocaleBundle) => () => void
}

/**
 * Namespace-scoped locale registry supporting multiple independent bundles
 * (for example a plugin's declarative settings locales and its browser bundle
 * locales) under one namespace. Disposing one registration removes only its
 * contribution and restores any base dictionary supplied at construction.
 */
export function createLocaleRegistry(
  baseDictionaries: Readonly<Record<string, WebLocaleBundle>> = {},
): LocaleRegistry {
  const bases = new Map<string, WebLocaleBundle>(Object.entries(baseDictionaries))
  const stacks = new Map<string, Array<{ id: number; bundle: WebLocaleBundle }>>()
  const composed = new Map<string, WebLocaleBundle>(bases)
  let nextId = 0

  const compose = (namespace: string): WebLocaleBundle => {
    const base = bases.get(namespace)
    const stack = stacks.get(namespace) ?? []
    const zh: Record<string, string> = { ...(base?.['zh-CN'] ?? {}) }
    const en: Record<string, string> = { ...(base?.en ?? {}) }
    for (const entry of stack) {
      if (entry.bundle['zh-CN']) Object.assign(zh, entry.bundle['zh-CN'])
      if (entry.bundle.en) Object.assign(en, entry.bundle.en)
    }
    return { 'zh-CN': zh, en }
  }

  return {
    get: (namespace) => composed.get(namespace),
    add(namespace, bundle) {
      const entry = { id: nextId++, bundle }
      const stack = stacks.get(namespace) ?? []
      stack.push(entry)
      stacks.set(namespace, stack)
      composed.set(namespace, compose(namespace))
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const active = stacks.get(namespace)
        if (!active) return
        const index = active.findIndex((item) => item.id === entry.id)
        if (index >= 0) active.splice(index, 1)
        if (active.length === 0) {
          stacks.delete(namespace)
          const base = bases.get(namespace)
          if (base) composed.set(namespace, base)
          else composed.delete(namespace)
          return
        }
        composed.set(namespace, compose(namespace))
      }
    },
  }
}
