import { useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { Button, LoadingState } from '@coworker/ui/primitives'
import { ChatMessageContent, Drawer, NoticeBanner } from '@coworker/ui/patterns'
import { ac } from './adminStyles'
import { useAdminI18n } from '../i18n/admin'
import { api } from './primitives'

interface PluginDocsResponse {
  markdown: string
  language: 'zh' | 'en'
  path: string
}

type DocsState =
  { kind: 'loading' } | { kind: 'ready'; markdown: string } | { kind: 'error'; message: string }

function docsLanguage(markdown: string): string {
  return /[\u3400-\u9fff]/.test(markdown) ? 'zh-CN' : 'en'
}

export function PluginDocsDrawer({
  pluginId,
  title,
  docsUrl,
  onDismiss,
}: {
  pluginId: string
  title: string
  docsUrl: string
  onDismiss: () => void
}) {
  const { language, t } = useAdminI18n()
  const [state, setState] = useState<DocsState>({ kind: 'loading' })

  useEffect(() => {
    let active = true
    setState({ kind: 'loading' })
    api<PluginDocsResponse>(
      `/api/admin/plugins/${encodeURIComponent(pluginId)}/docs?lang=${language}`,
    )
      .then((doc) => {
        if (active) setState({ kind: 'ready', markdown: doc.markdown })
      })
      .catch((error: unknown) => {
        if (active) {
          setState({
            kind: 'error',
            message: error instanceof Error ? error.message : t('common.operation_failed'),
          })
        }
      })
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads active language
  }, [pluginId, language])

  return (
    <Drawer
      size="lg"
      eyebrow={t('plugins.plugin_documentation')}
      title={title}
      description={<code className={ac('plugin-docs-source')}>{pluginId}</code>}
      closeLabel={t('plugins.close_documentation')}
      onDismiss={onDismiss}
      footer={
        <Button
          size="sm"
          variant="outline"
          onClick={() => window.open(docsUrl, '_blank', 'noopener,noreferrer')}
        >
          <ExternalLink size={14} />
          {t('plugins.open_in_browser')}
        </Button>
      }
    >
      {state.kind === 'loading' && <LoadingState message={t('common.loading')} />}
      {state.kind === 'error' && (
        <NoticeBanner tone="danger" role="alert">
          {t('plugins.documentation_unavailable')}
          {state.message && state.message !== t('plugins.documentation_unavailable') ? (
            <span className={ac('plugin-docs-error-detail')}>{state.message}</span>
          ) : null}
        </NoticeBanner>
      )}
      {state.kind === 'ready' && (
        <div className={ac('plugin-docs-markdown')} lang={docsLanguage(state.markdown)}>
          <ChatMessageContent
            text={state.markdown}
            breaks={false}
            copyCodeLabel={t('common.copy_code')}
            copiedCodeLabel={t('common.copied')}
          />
        </div>
      )}
    </Drawer>
  )
}
