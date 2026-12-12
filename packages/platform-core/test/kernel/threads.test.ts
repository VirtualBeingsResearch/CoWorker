/**
 * Comment threads: the one place a discussion about anything is kept.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import { PLATFORM_EVENT } from '../../src/events.js'
import {
  DOC,
  ITEM,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  openHarness,
  type Harness,
} from './harness.js'
import { AGENT } from './harness.js'

const ANCHOR = {
  block_id: 'blk_0002',
  quote_text: '客户端断线重连间隔固定为 5 秒',
  yjs_rel_start_b64: 'AAECAwQ=',
  yjs_rel_end_b64: 'AAECAwU=',
}
const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    if (!isPlatformError(thrown)) return `driver error: ${String(thrown)}`
    return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
  }
}

let h: Harness
beforeEach(async () => {
  h = await openHarness()
  h.access.allow(NICK.account_id, DOC, 'edit')
  h.access.allow(AGENT.account_id, DOC, 'comment')
  h.access.allow(OTHER.account_id, DOC, 'view')
  h.modules.doc.titles.set(DOC, 'im-proto 网络规范')
})
afterEach(async () => {
  await h.close()
})

const inboxOf = async (accountId: string) =>
  (await h.kernel.inbox.list({ recipient_id: accountId })).map(
    ({ event_type, title, summary, actor_id, payload }) => ({
      event_type,
      title,
      summary,
      actor_id,
      payload,
    }),
  )

describe('comment threads', () => {
  it('opens a thread by a passage, keeps where it hangs, and tells of it once the write is kept', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), {
      space_id: SPACE,
      object_uri: DOC,
      anchor: ANCHOR,
    })
    expect(thread).toMatchObject({
      space_id: SPACE,
      object_uri: DOC,
      anchor: ANCHOR,
      status: 'open',
      created_by: NICK.account_id,
    })
    expect(await h.kernel.repos.threads.getThread(thread.thread_id)).toEqual(thread)
    // What was done is on record, by whom and of what kind.
    const [entry] = await h.kernel.repos.audit.list(SPACE)
    expect(entry).toMatchObject({
      actor_id: NICK.account_id,
      actor_kind: 'human',
      action: 'thread.open',
      target_uri: DOC,
    })
    expect(
      h.events.map(({ event_type, object_uri, payload }) => [event_type, object_uri, payload]),
    ).toEqual([
      [PLATFORM_EVENT.COMMENT_CREATED, DOC, { thread_id: thread.thread_id, comment_id: null }],
    ])
  })

  it('takes a thread on an object only for an account that may comment on it', async () => {
    // Seeing the object is not discussing it.
    expect(
      await outcome(() =>
        h.kernel.threads.open(actor(OTHER), { space_id: SPACE, object_uri: DOC }),
      ),
    ).toBe('permission_denied {"action":"comment"}')
    expect(
      await outcome(() =>
        h.kernel.threads.open(actor(OUTSIDER), { space_id: SPACE, object_uri: DOC }),
      ),
    ).toBe('permission_denied {"action":"comment"}')
    // An object of another Space is not discussed in this one.
    expect(
      await outcome(() =>
        h.kernel.threads.open(actor(NICK), { space_id: 'elsewhere', object_uri: DOC }),
      ),
    ).toBe('invalid_params {"object_uri":"not_in_this_space"}')
    expect(await h.kernel.repos.threads.listThreads(SPACE, DOC)).toEqual([])
    expect(h.events).toEqual([])
  })

  it('links what a comment names, and puts the accounts it calls in their inbox', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: DOC })
    const body =
      '请看 obj:work:team:wrk_01HZX0ITEM00000000000#blk_3 与 #CORE-108：' +
      'cc @peer@team-a.com、@coworker-agnt@team-a.com、@strngr@team-a.com，' +
      '还有 @nick@team-a.com（作者本人）与 @nobody@team-a.com。'
    const comment = await h.kernel.threads.comment(actor(NICK), thread.thread_id, body)
    expect(comment).toMatchObject({
      thread_id: thread.thread_id,
      author_id: NICK.account_id,
      body_md: body,
    })
    // What the comment names is part of it: the objects, and the short key that
    // is resolved in the Space it was written in.
    expect(comment.mentions).toEqual([ITEM, '#CORE-108'])
    expect(await h.kernel.graph.graph(SPACE, DOC)).toMatchObject([
      { direction: 'out', relation: 'mentions', other_uri: ITEM, created_by: NICK.account_id },
    ])

    // An account that may see the object is told, with the words around its name.
    // One that may not is told nothing, and so are whoever wrote the comment
    // and a handle that is nobody's.
    const [notice] = await h.kernel.inbox.list({ recipient_id: OTHER.account_id })
    expect(notice).toMatchObject({
      category: 'assign_mention',
      event_type: PLATFORM_EVENT.OBJECT_MENTIONED,
      title: 'im-proto 网络规范',
      actor_id: NICK.account_id,
      payload: { thread_id: thread.thread_id, comment_id: comment.comment_id },
    })
    expect(notice!.summary).toMatch(/^….*@peer@team-a\.com.*…$/u)
    expect(notice!.summary).not.toContain('\n')
    expect((await inboxOf(AGENT.account_id)).map(({ event_type }) => event_type)).toEqual([
      PLATFORM_EVENT.OBJECT_MENTIONED,
    ])
    expect(await inboxOf(OUTSIDER.account_id)).toEqual([])
    expect(await inboxOf(NICK.account_id)).toEqual([])
    expect(h.events.at(-1)).toMatchObject({
      event_type: PLATFORM_EVENT.COMMENT_CREATED,
      actor_id: NICK.account_id,
      actor_kind: 'human',
      payload: { thread_id: thread.thread_id, comment_id: comment.comment_id },
    })
  })

  it('does not link an object to itself, and does not count a reference twice', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: DOC })
    await h.kernel.threads.comment(
      actor(NICK),
      thread.thread_id,
      `这篇文档 obj:doc:team:doc_01HZX0DOC0000000000000 自己，以及 ${ITEM}`,
    )
    await h.kernel.threads.comment(actor(NICK), thread.thread_id, `再说一次 ${ITEM}，还有 ${ITEM}`)
    expect((await h.kernel.graph.graph(SPACE, DOC)).map(({ other_uri }) => other_uri)).toEqual([
      ITEM,
    ])
  })

  it('lets only whoever wrote a comment rewrite it, and an admin remove it', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: DOC })
    const comment = await h.kernel.threads.comment(actor(AGENT), thread.thread_id, '第一稿')
    expect(
      await outcome(() =>
        h.kernel.threads.editComment(actor(NICK), comment.comment_id, '别人改的'),
      ),
    ).toBe('permission_denied {"action":"edit"}')
    const edited = await h.kernel.threads.editComment(
      actor(AGENT),
      comment.comment_id,
      '第二稿 obj:work:team:wrk_01HZX0ITEM00000000000',
    )
    expect(edited).toMatchObject({
      comment_id: comment.comment_id,
      body_md: '第二稿 obj:work:team:wrk_01HZX0ITEM00000000000',
      mentions: [ITEM],
    })
    expect(edited.edited_at).not.toBeNull()

    // Someone who only comments may not remove another's words.
    h.access.allow(OTHER.account_id, DOC, 'comment')
    expect(
      await outcome(() => h.kernel.threads.deleteComment(actor(OTHER), comment.comment_id)),
    ).toBe('permission_denied {"action":"admin"}')
    h.access.allow(OTHER.account_id, DOC, 'admin')
    const removed = await h.kernel.threads.deleteComment(actor(OTHER), comment.comment_id)
    // The comment stays where it was, as removed.
    expect(removed).toMatchObject({
      comment_id: comment.comment_id,
      body_md: '',
      mentions: [],
      author_id: AGENT.account_id,
    })
    expect(removed.deleted_at).not.toBeNull()
    expect(await h.kernel.threads.listComments(actor(NICK), thread.thread_id)).toEqual([removed])
    // A soft-deleted comment cannot be edited back to life.
    expect(
      await outcome(() => h.kernel.threads.editComment(actor(AGENT), comment.comment_id, '复活')),
    ).toBe('block_or_version_conflict')
    expect(await h.kernel.threads.listComments(actor(NICK), thread.thread_id)).toEqual([removed])
    expect((await h.kernel.repos.audit.list(SPACE)).map(({ action }) => action)).toEqual([
      'comment.delete',
      'comment.edit',
      'comment.create',
      'thread.open',
    ])
  })

  it('closes a thread and opens it again', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: DOC })
    const closed = await h.kernel.threads.setStatus(actor(AGENT), thread.thread_id, 'resolved')
    expect(closed).toMatchObject({ status: 'resolved', resolved_by: AGENT.account_id })
    expect(await h.kernel.threads.listThreads(actor(OTHER), DOC, 'open')).toEqual([])
    expect(await h.kernel.threads.listThreads(actor(OTHER), DOC, 'resolved')).toEqual([closed])
    // Opened again, it no longer says who had closed it.
    expect(await h.kernel.threads.setStatus(actor(AGENT), thread.thread_id, 'open')).toEqual(thread)
    expect(
      h.events.slice(-2).map(({ event_type, payload }) => [event_type, payload.status]),
    ).toEqual([
      [PLATFORM_EVENT.COMMENT_UPDATED, 'resolved'],
      [PLATFORM_EVENT.COMMENT_UPDATED, 'open'],
    ])
    expect(
      await outcome(() => h.kernel.threads.setStatus(actor(NICK), 'thr_nowhere', 'resolved')),
    ).toBe('not_found')
  })

  it('lets an account that may not see the object find out nothing about its threads', async () => {
    const thread = await h.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: DOC })
    expect(await outcome(() => h.kernel.threads.listThreads(actor(OUTSIDER), DOC))).toBe(
      'permission_denied {"action":"view"}',
    )
    expect(
      await outcome(() => h.kernel.threads.listComments(actor(OUTSIDER), thread.thread_id)),
    ).toBe('permission_denied {"action":"view"}')
    expect(await h.kernel.threads.listThreads(actor(OTHER), DOC)).toEqual([thread])
    expect(
      await outcome(() => h.kernel.threads.comment(actor(NICK), thread.thread_id, '   ')),
    ).toBe('invalid_params {"body_md":"empty"}')
    expect(await outcome(() => h.kernel.threads.comment(actor(NICK), 'thr_nowhere', 'x'))).toBe(
      'not_found',
    )
  })
})
