import type { Dispose } from '@coworker/plugin-sdk'

/**
 * Manages `<style>` and `<link rel="stylesheet">` tags injected by dynamically
 * loaded browser plugins. Every element is tagged with `data-cw-plugin-id` and
 * `data-cw-style-id` so teardown leaves zero CSS residue in `<head>`.
 */
export function mountPluginCss(pluginId: string, styleId: string, cssText: string): Dispose {
  const existing = document.head.querySelector<HTMLStyleElement>(
    `style[data-cw-plugin-id="${CSS.escape(pluginId)}"][data-cw-style-id="${CSS.escape(styleId)}"]`,
  )
  const el = existing ?? document.createElement('style')
  el.dataset.cwPluginId = pluginId
  el.dataset.cwStyleId = styleId
  el.textContent = cssText
  if (!existing) document.head.appendChild(el)
  return () => {
    el.remove()
  }
}

export function mountPluginStylesheet(pluginId: string, styleId: string, href: string): Dispose {
  const existing = document.head.querySelector<HTMLLinkElement>(
    `link[data-cw-plugin-id="${CSS.escape(pluginId)}"][data-cw-style-id="${CSS.escape(styleId)}"]`,
  )
  const el = existing ?? document.createElement('link')
  el.rel = 'stylesheet'
  el.href = href
  el.dataset.cwPluginId = pluginId
  el.dataset.cwStyleId = styleId
  if (!existing) document.head.appendChild(el)
  return () => {
    el.remove()
  }
}

/** Prefetches a stylesheet URL before swapping plugin versions so load errors leave the old version intact. */
export async function prefetchStylesheet(href: string): Promise<void> {
  const response = await fetch(href)
  if (!response.ok) {
    throw new Error(`Failed to load stylesheet (${response.status}): ${href}`)
  }
}

export function clearPluginStyles(pluginId: string): void {
  const selector = `[data-cw-plugin-id="${CSS.escape(pluginId)}"]`
  for (const el of document.head.querySelectorAll(selector)) {
    el.remove()
  }
}
