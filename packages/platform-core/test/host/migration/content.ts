/**
 * What goes into a Space so that a move of it has something to carry: a page
 * of every kind, read back the one way a bundle writes it.
 */
import * as Y from 'yjs'
import { actorOf, type AccountRecord } from '../../../src/account.js'
import { CARRIED, ROW_PAGE, carriedRow, pageOf } from '../../../src/host/migration/records.js'
import { MIGRATION_LIMITS, unpackBundle } from '../../../src/host/migration/index.js'
import type { DocumentRecord } from '../../../src/storage/index.js'
import type { MoveHost } from './harness.js'

/** A file's content: not text, so that no encoding on the way can be taken for granted. */
export const FILE = Buffer.concat([
  Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1'),
  Buffer.from(Array.from({ length: 4096 }, (_, at) => (at * 7919 + 13) % 256)),
])

export interface Filled {
  readonly spaceId: string
  readonly page: DocumentRecord
  readonly child: DocumentRecord
  readonly pageUri: string
  readonly childUri: string
  /** The project work is made in: `work.create` is asked of it. */
  readonly projectUri: string
  readonly itemUri: string
  readonly taskUri: string
  readonly fileNodeId: string
  readonly fileSha256: string
  readonly folderUri: string
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('not a string')
  return value
}

/** Reads the files of a bundle whole, with the reader a host reads one with. */
export const filesOf = async (bundle: Uint8Array): Promise<Map<string, Buffer>> => {
  const files = new Map<string, Buffer>()
  await unpackBundle(
    (async function* () {
      yield bundle
    })(),
    MIGRATION_LIMITS,
    {
      // The manifest is handed over as it was written; every other file is read in pieces.
      accept: async (_manifest, written) =>
        void files.set('manifest.json', Buffer.from(written, 'utf8')),
      take: async (file, _place, chunks) => {
        const parts: Uint8Array[] = []
        for await (const chunk of chunks) parts.push(chunk)
        files.set(file.path, Buffer.concat(parts))
      },
    },
  )
  return files
}

export const linesOf = (file: Buffer | undefined): string[] =>
  file ? file.toString('utf8').split('\n').filter(Boolean) : []

/** A bundle read from a host's answer to `POST …/export`. */
export const bundleOf = async (
  response: Response,
): Promise<{ bytes: Uint8Array; sha256: string | null }> => ({
  bytes: new Uint8Array(await response.arrayBuffer()),
  sha256: response.headers.get('x-space-bundle-sha256'),
})

/**
 * Fills a Space as a team would over a week: a Tag, a second member who
 * administers and holds it, a chat the Tag opens, pages with a page inside
 * one, a project with work in it, a file with a second version, a discussion,
 * progress, a grant, a link to an outside system and a link between two
 * objects. Nothing in it is written twice, so that a row carried twice would
 * be seen.
 */
export const fill = async (
  host: MoveHost,
  owner: AccountRecord,
  peer: AccountRecord,
  spaceId: string,
): Promise<Filled> => {
  const me = actorOf(owner)
  const them = actorOf(peer)
  const node = host.host.node_id
  const { rooms } = host.host
  const room = (action: string, params: Record<string, unknown>) =>
    rooms.action({ room_id: spaceId, host_node_id: node, actor: owner.account_id, action, params })

  // Governance, as `im-proto` carries it out: a Tag, a member who holds it and administers, a chat the Tag opens.
  await room('space.tag.create', { tag_id: 'frontend', name: '前端', color: '#3366FF' })
  const invited = await rooms.issueInvite({
    room_id: spaceId,
    host_node_id: node,
    actor: owner.account_id,
    target_node_id: node,
    target_actor: peer.account_id,
  })
  if (!('invite_id' in invited)) throw new Error('the invite was refused')
  // As on a host whose store takes a moment: the invitation is out before it is answered.
  await new Promise((done) => setTimeout(done, 5))
  const joined = await rooms.respondInvite(text(invited.invite_id), peer.account_id, 'accept')
  if (!('status' in joined) || joined.status !== 'joined')
    throw new Error('the invite was not taken')
  const member_id = `${peer.account_id}@${node}`
  await host.node.governSpace(me, spaceId, 'space.members.set_role', { member_id, role: 'admin' })
  await host.node.governSpace(me, spaceId, 'space.member.set_tags', {
    member_id,
    tag_ids: ['frontend'],
  })
  await room('space.update_meta', { description: '核心研发团队的空间' })
  await room('space.settings', { allow_comments: true, members_visible: true })
  const linked = await room('space.room.create', {
    room_id: 'design',
    host_node_id: node,
    kind: 'group',
    name: '设计评审',
    access_tags: ['frontend'],
    tag_match_mode: 'any',
  })
  if (!('status' in linked) || linked.status !== 'accepted')
    throw new Error('the chat was not linked')
  await rooms.create({
    kind: 'group',
    room_id: 'design',
    name: '设计评审',
    actor: owner.account_id,
    parent_space: { room_id: spaceId, host_node_id: node },
  })

  // Pages, one inside the other, each written by somebody else.
  const { docs } = host.platform.modules.doc
  const page = await docs.create(me, {
    space_id: spaceId,
    title: 'im-proto 网络规范',
    markdown:
      '# im-proto 网络规范\n\n第一段：节点配对。\n\n- 项 A\n- 项 B\n\n```ts\nconst x = 1\n```\n',
  })
  const child = await docs.create(them, {
    space_id: spaceId,
    title: '多跳中继',
    markdown: '## 多跳中继\n\n正文。\n',
    parent_doc_id: page.doc_id,
  })
  const pageUri = `obj:doc:${spaceId}:${page.doc_id}`
  const childUri = `obj:doc:${spaceId}:${child.doc_id}`

  // A project with work in it: an item, a task inside it, a discussion, progress, a link out.
  const space = `space:${spaceId}`
  const project = await host.run(me, space, 'space.project.create', {
    project_key: 'core',
    name: 'Core',
  })
  const at = text(project['uri'])
  const item = await host.run(them, at, 'work.create', {
    title: '修复多跳中继断链后的 PendingJoin 幂等重试异常',
    type: 'bug',
    priority: 'p0',
    markdown: '复现步骤……',
    assignee_ids: [owner.account_id],
  })
  const task = await host.run(me, at, 'work.create', {
    title: '补一条回归测试',
    parent_item_id: text(item['item_id']),
  })
  const itemUri = text(item['uri'])
  const taskUri = text(task['uri'])
  await host.run(me, itemUri, 'work.comment', { text: '我先看一下 relay 的日志。' })
  await host.run(them, taskUri, 'work.progress.upsert', {
    title: '排查重试逻辑',
    status: 'in_progress',
    step: { label: '定位根因', status: 'running' },
  })
  await host.run(them, itemUri, 'work.link.add', {
    external_ref: '482',
    url: 'https://github.com/virtualbeings/im-proto/pull/482',
    provider: 'github',
  })
  await host.run(me, space, 'space.grant.set', {
    object_uri: childUri,
    principal_type: 'account',
    principal_id: peer.account_id,
    permission: 'admin',
    override_mode: 'grant',
  })
  await host.platform.kernel.graph.link({
    space_id: spaceId,
    source_uri: itemUri,
    target_uri: pageUri,
    relation: 'fixes',
    context_snippet: '按规范第 3 节',
    created_by: owner.account_id,
  })

  // A folder, a file in it, and a second version of the file.
  const folder = await host.run(me, space, 'space.drive.create_folder', { name: 'specs' })
  const folderUri = text(folder['uri'])
  const token = await host.token(peer)
  const put = await host.fetch(
    'POST',
    `/platform/v1/spaces/${spaceId}/drive/files?name=${encodeURIComponent('规范.pdf')}&parent_id=${encodeURIComponent(text(folder['node_id']))}`,
    {
      token,
      body: new Blob([FILE.subarray(0, 2048)]),
      headers: { 'content-type': 'application/pdf' },
    },
  )
  const nodeOf = (response: Response) =>
    response.json().then((body) => (body as { node: Record<string, unknown> }).node)
  if (put.status !== 201 && put.status !== 200)
    throw new Error(`the file was refused: ${put.status}`)
  const fileNode = await nodeOf(put)
  const fileNodeId = text(fileNode['node_id'])
  const revised = await host.fetch('PUT', `/platform/v1/drive/${spaceId}/${fileNodeId}/versions`, {
    token,
    body: new Blob([FILE]),
    headers: { 'content-type': 'application/pdf' },
  })
  if (revised.status !== 201 && revised.status !== 200)
    throw new Error(`the version was refused: ${revised.status}`)
  const fileSha256 = text((await nodeOf(revised))['latest_sha256'])

  return {
    spaceId,
    page,
    child,
    pageUri,
    childUri,
    projectUri: at,
    itemUri,
    taskUri,
    fileNodeId,
    fileSha256,
    folderUri,
  }
}

/** Every row of a Space in every carried table, as a bundle writes it, sorted. */
export const rowsOf = async (
  host: MoveHost,
  spaceId: string,
): Promise<Record<string, string[]>> => {
  const out: Record<string, string[]> = {}
  for (const carried of CARRIED) {
    const rows: string[] = []
    for (let offset = 0; ; offset += ROW_PAGE) {
      const page = pageOf(host.store.db, carried, spaceId, offset)
      const found = await host.store.db.all(page.sql, page.params)
      for (const row of found) rows.push(JSON.stringify(carriedRow(carried.table, row)))
      if (found.length < ROW_PAGE) break
    }
    out[carried.table.name] = rows.sort()
  }
  return out
}

/** The state vector of a document as a host keeps it: two documents with the same one hold the same content. */
export const vectorOf = async (host: MoveHost, docId: string): Promise<Uint8Array> => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, await host.platform.modules.doc.docs.stateOf(docId))
  return Y.encodeStateVector(doc)
}
