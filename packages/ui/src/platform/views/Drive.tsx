/*
 * The files of a Space: folders and the files in them, read folder by
 * folder, with a file put in or taken out as its bytes and nothing else.
 *
 * A file's content is fetched as the account and handed to the browser from
 * the page, never opened by an address: an address cannot carry who is
 * asking, and a file is not for anybody who can guess where it is.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState } from 'react'
import { formatBytes, agoOf } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { DriveNodeView, ProjectionView } from '../types.js'
import { Button, EmptyState, FileInput, Input, Skeleton } from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { Download, File, Folder, Upload } from '../../icons/index.js'
import { HostMark, PageHead } from '../ui/shell.js'
import { useLoad, useSurface } from '../surface.js'

export function Drive({ spaceId, nodeId }: { spaceId: string; nodeId?: string }) {
  const tr = useTr()
  const { client, space, go } = useSurface()
  const here = useMemo(() => (nodeId ? `obj:drive:${spaceId}:${nodeId}` : ''), [nodeId, spaceId])
  const listing = useLoad(spaceId, `drive:${here}`, async () =>
    here
      ? client.run<{ nodes: DriveNodeView[] }>(here, 'drive.list')
      : client.run<{ nodes: DriveNodeView[] }>(`space:${spaceId}`, 'space.drive.list'),
  )
  // The root is the Space's: what may be made in it is asked of the Space. A folder is asked of itself.
  const help = useLoad(spaceId, `help:${here}`, () =>
    here ? client.help(here) : client.help(`space:${spaceId}`),
  )
  // Where this folder is: each one up to the root, by its own name.
  const path = useLoad(spaceId, `path:${here}`, async () => {
    const chain: DriveNodeView[] = []
    let at = nodeId
    for (let depth = 0; at && depth < 32; depth++) {
      const read = await client.run<ProjectionView>(`obj:drive:${spaceId}:${at}`, 'drive.read')
      const front = read.frontmatter as { name?: string; parent_id?: string | null; kind?: string }
      chain.unshift({
        uri: read.object_uri,
        node_id: at,
        kind: front.kind === 'file' ? 'file' : 'folder',
        name: front.name ?? at,
        mime_type: null,
        size_bytes: 0,
        version: read.version,
        sha256: null,
        parent_id: front.parent_id ?? null,
        updated_at: String(read.frontmatter['updated_at'] ?? ''),
      })
      at = front.parent_id ?? undefined
    }
    return chain
  })
  const can = (action: string): boolean =>
    help.status === 'ready' &&
    help.data.actions.some(
      (one) =>
        one.name === (here || action !== 'drive.update' ? action : 'space.drive.create_folder'),
    )
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [folder, setFolder] = useState('')
  const take = (node: DriveNodeView): void => {
    setBusy(true)
    client
      .fetchFile(spaceId, node.node_id)
      .then(async (answer) => {
        if (!answer.ok) throw new Error(tr('platform.ui.common.notDone'))
        const url = URL.createObjectURL(await answer.blob())
        const link = document.createElement('a')
        link.href = url
        link.download = node.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 10_000)
      })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const put = (files: FileList | null): void => {
    if (!files?.length) return
    setBusy(true)
    Promise.all(
      [...files].map((file) =>
        client.upload(
          spaceId,
          { name: file.name, parent_id: nodeId ?? null, type: file.type },
          file,
        ),
      ),
    )
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const make = (): void => {
    if (!folder.trim()) return
    setBusy(true)
    client
      .run(`space:${spaceId}`, 'space.drive.create_folder', {
        name: folder.trim(),
        ...(nodeId ? { parent_id: nodeId } : {}),
      })
      .then(() => setFolder(''))
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const nodes = listing.status === 'ready' ? listing.data.nodes : []

  if (listing.status === 'failed')
    return <Failure failure={listing.failure} again={listing.again} />
  return (
    <div className={pwClass('pw-page')} data-pw-page="drive" data-pw-uri={here}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          ...(path.status === 'ready'
            ? path.data.map((node) => ({
                label: node.name,
                go: () => go({ view: 'drive', space_id: spaceId, node_id: node.node_id }),
              }))
            : []),
          ...(path.status === 'ready' && path.data.length === 0
            ? [{ label: tr('platform.ui.group.drive') }]
            : path.status === 'ready'
              ? []
              : [{ label: tr('platform.ui.common.loading') }]),
        ]}
        right={
          <>
            <span className={pwClass('pw-head-host')}>
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {can('drive.update') && (
              <>
                <FileInput
                  buttonVariant="primary"
                  buttonSize="sm"
                  browseLabel={
                    <>
                      <Upload /> {tr('platform.ui.drive.upload')}
                    </>
                  }
                  multiple
                  aria-label={tr('platform.ui.drive.upload')}
                  disabled={busy}
                  data-pw-upload
                  showName={false}
                  onChange={(event) => {
                    put(event.target.files)
                    event.target.value = ''
                  }}
                />
              </>
            )}
          </>
        }
      />
      {can('drive.update') && (
        <form
          className={pwClass('pw-toolbar')}
          data-cw-toolbar
          data-pw-new-folder
          onSubmit={(event) => {
            event.preventDefault()
            make()
          }}
        >
          <Input
            value={folder}
            maxLength={120}
            placeholder={tr('platform.ui.drive.folderName')}
            aria-label={tr('platform.ui.drive.folderName')}
            onChange={(event) => setFolder(event.target.value)}
          />
          <Button variant="primary" size="sm" type="submit" disabled={busy || !folder.trim()}>
            {tr('platform.ui.drive.newFolder')}
          </Button>
        </form>
      )}
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {failure}
        </p>
      )}
      {listing.status === 'loading' && <Skeleton rows={5} />}
      {listing.status === 'ready' && nodes.length === 0 && (
        <EmptyState message={tr('platform.ui.drive.empty')} />
      )}
      {listing.status === 'ready' && nodes.length > 0 && (
        <table className={pwClass('pw-table')} data-pw-drive-list>
          <thead>
            <tr>
              <th>{tr('platform.ui.drive.name')}</th>
              <th>{tr('platform.ui.drive.size')}</th>
              <th>{tr('platform.ui.drive.version')}</th>
              <th>{tr('platform.ui.drive.updated')}</th>
              <th>{tr('platform.ui.drive.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((node) => (
              <tr key={node.node_id} data-pw-node={node.node_id} data-pw-node-kind={node.kind}>
                <td>
                  <Button
                    variant="plain"
                    type="button"
                    className={pwClass('pw-link-button pw-drive-name')}
                    data-pw-uri={node.uri}
                    onClick={() =>
                      node.kind === 'folder'
                        ? go({ view: 'drive', space_id: spaceId, node_id: node.node_id })
                        : take(node)
                    }
                  >
                    {node.kind === 'folder' ? <Folder /> : <File />} {node.name}
                  </Button>
                </td>
                <td className={pwClass('pw-muted')}>
                  {node.kind === 'file' ? formatBytes(node.size_bytes) : ''}
                </td>
                <td className={pwClass('pw-muted')}>v{node.version}</td>
                <td className={pwClass('pw-muted')}>
                  <time dateTime={node.updated_at}>
                    {agoOf(node.updated_at, Date.now(), agoWords(tr))}
                  </time>
                </td>
                <td>
                  {node.kind === 'file' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      data-pw-download={node.node_id}
                      onClick={() => take(node)}
                    >
                      <Download /> {tr('platform.ui.drive.download')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

const agoWords = (tr: Translate) => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})
