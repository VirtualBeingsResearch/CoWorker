import * as React from 'react'
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'

type Translate = (key: string, vars?: Record<string, string | number>) => string

/**
 * Localized chrome for DSH's Markdown renderer. Memoize this object per locale
 * at the render site: `MarkdownText` keys its streaming render cache by labels
 * identity, so a fresh object on every render discards that cache.
 */
export function markdownLabels(t: Translate): MarkdownLabels {
  return {
    code: {
      copyLabel: t('markdown.copy'),
      copiedLabel: t('markdown.copied'),
    },
    footnotes: t('markdown.footnotes'),
  }
}

/** Render Coworker message Markdown through DSH's native chat renderer. */
export function Markdown(props: { text: string; labels: MarkdownLabels }): React.ReactElement {
  return <MarkdownText text={props.text} labels={props.labels} />
}
