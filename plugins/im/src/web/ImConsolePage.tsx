import type { PluginHostContext } from '@coworker/plugin-sdk'
import {
  WEB_API_SERVICE,
  WEB_CHROME_SERVICE,
  WEB_FORMAT_SERVICE,
  WEB_ROUTER_SERVICE,
  usePluginI18n,
  useWebLocation,
} from '@coworker/web-contracts'
import { Button, Tabs, Tag } from '@coworker/ui/primitives'
import { RefreshCw } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { createImApiClient } from './api.js'
import styles from './im.module.css'
import { IM_PLUGIN_ID, LoadState, useAsyncLoad } from './shared.js'

type OpsView = 'network' | 'rooms' | 'relay' | 'attention'
const OPS_VIEWS: readonly OpsView[] = ['network', 'rooms', 'relay', 'attention']

const LazyNetworkPeersView = lazy(() => import('./NetworkPeersView.js'))
const LazyHostedRoomsView = lazy(() => import('./HostedRoomsView.js'))
const LazyRelayView = lazy(() => import('./RelayView.js'))
const LazyAttentionPolicyView = lazy(() => import('./AttentionPolicyView.js'))

function parseViewFromSearch(search: string): OpsView {
  const params = new URLSearchParams(search)
  const raw = params.get('im_ops_view') ?? params.get('view') ?? 'network'
  return (OPS_VIEWS as readonly string[]).includes(raw) ? (raw as OpsView) : 'network'
}

export function ImConsolePage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t, language } = usePluginI18n(ctx, IM_PLUGIN_ID)
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const format = useMemo(() => ctx.services.require(WEB_FORMAT_SERVICE), [ctx])
  const chrome = useMemo(() => ctx.services.require(WEB_CHROME_SERVICE), [ctx])
  const router = useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx])
  const imApi = useMemo(() => createImApiClient(webApi), [webApi])
  const location = useWebLocation(ctx)
  const view = parseViewFromSearch(location.search)

  const changeView = useCallback(
    (next: OpsView) => {
      const nextUrl = new URL(location.href)
      if (next === 'network') nextUrl.searchParams.delete('im_ops_view')
      else nextUrl.searchParams.set('im_ops_view', next)
      nextUrl.searchParams.delete('view')
      router.navigate(`${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`, { replace: true })
    },
    [location.href, router],
  )

  const node = useAsyncLoad((signal) => imApi.fetchImNode(signal), [imApi])
  const rooms = useAsyncLoad((signal) => imApi.fetchRooms(signal), [imApi])
  const [refreshKey, setRefreshKey] = useState(0)
  const roomCount = rooms.data?.length ?? 0
  const online = Boolean(node.data)
  const imUnavailable = !node.loading && !node.data && Boolean(node.error)

  const reloadNode = node.reload
  const reloadRooms = rooms.reload

  const refresh = useCallback(() => {
    setRefreshKey((current) => current + 1)
    void reloadNode()
    void reloadRooms()
  }, [reloadNode, reloadRooms])

  const tabs = useMemo(
    () => (
      <Tabs<OpsView>
        variant="underline"
        label={t('IM 运维视图')}
        value={view}
        onChange={changeView}
        options={[
          { value: 'network', label: t('协作网络') },
          {
            value: 'rooms',
            label: rooms.data ? `${t('托管房间与存储')} (${roomCount})` : t('托管房间与存储'),
          },
          { value: 'relay', label: t('中继健康与队列') },
          { value: 'attention', label: t('注意力与房间策略') },
        ]}
      />
    ),
    [view, rooms.data, roomCount, changeView, t],
  )

  const actions = useMemo(
    () => (
      <>
        <Tag shape="pill" tone={online ? 'success' : 'neutral'} dot>
          {t(imUnavailable ? '已停用' : '节点在线')}
        </Tag>
        <Button
          size="sm"
          onClick={refresh}
          disabled={node.loading || rooms.loading}
          aria-label={t('刷新')}
        >
          <RefreshCw size={14} />
          {t('刷新')}
        </Button>
      </>
    ),
    [online, imUnavailable, refresh, node.loading, rooms.loading, t],
  )

  useEffect(() => {
    const dispose = chrome.publish({
      description: t('本机节点治理、托管房间与点对点策略'),
      ...(imUnavailable ? {} : { tabs }),
      actions,
    })
    return () => {
      void dispose()
    }
  }, [chrome, t, imUnavailable, tabs, actions, language])

  if (imUnavailable) {
    return (
      <div className={styles.page} data-cw-plugin-panel={IM_PLUGIN_ID}>
        <section className={styles.card}>
          <div className={styles.sectionTitle}>
            <div className={styles.sectionTitleCopy}>
              <h2 className={styles.sectionHeading}>{t('IM 插件未启用或暂不可用')}</h2>
              <p className={styles.sectionNote}>
                {node.error
                  ? t(
                      '无法访问本机 IM 节点接口（{{error}}）。如果已停用 builtin:im 插件，可前往设置中的插件管理重新启用。',
                      { error: node.error },
                    )
                  : t('builtin:im 插件当前未启用，可前往设置中的插件管理重新启用。')}
              </p>
            </div>
            <Button
              size="sm"
              variant="primary"
              onClick={() => router.navigate('/admin?section=plugins')}
            >
              {t('前往插件管理')}
            </Button>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className={styles.page} data-cw-plugin-panel={IM_PLUGIN_ID}>
      <Suspense fallback={<LoadState t={t} />}>
        {view === 'network' && (
          <LazyNetworkPeersView
            imApi={imApi}
            format={format}
            t={t}
            node={node}
            refreshKey={refreshKey}
            onRoomsChanged={() => void rooms.reload()}
          />
        )}
        {view === 'rooms' && (
          <LazyHostedRoomsView
            imApi={imApi}
            format={format}
            t={t}
            node={node}
            rooms={rooms}
            refreshKey={refreshKey}
          />
        )}
        {view === 'relay' && (
          <LazyRelayView imApi={imApi} format={format} t={t} refreshKey={refreshKey} />
        )}
        {view === 'attention' && (
          <LazyAttentionPolicyView
            imApi={imApi}
            format={format}
            t={t}
            node={node}
            refreshKey={refreshKey}
          />
        )}
      </Suspense>
    </div>
  )
}

export default ImConsolePage
