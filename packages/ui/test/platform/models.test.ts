/**
 * What the interface works out for itself: the addresses of the platform (with
 * a Space in them and no host, so that they read the same after a move), where
 * a page is written in an address, and the little a page works out from what
 * it was answered.
 */
import { describe, expect, it } from 'vitest'
import {
  MODULES,
  objectUri,
  parseUri,
  projectUri,
  spaceOf,
  spaceUri,
} from '@coworker/ui/platform/uri'
import {
  addressOf,
  agoOf,
  badgeOf,
  boardOf,
  chatAskedAfter,
  chatFollowed,
  chatOpened,
  chatSaid,
  CATEGORIES,
  diffLines,
  formatBytes,
  groupInbox,
  hashOfPlace,
  hueOf,
  initialsOf,
  INBOX_FILTERS,
  momentOf,
  placeOfHash,
  safeHref,
  tagIdOf,
  withoutBlockMarks,
  type Place,
} from '@coworker/ui/platform/models'
import type {
  ChatMessageView,
  ChatPageView,
  InboxItemView,
  ProjectInfoView,
  WorkItemView,
} from '@coworker/ui/platform/types'
import { placeOfUri } from '@coworker/ui/platform'

describe('an address', () => {
  it('names a Space, a project, a proposal, or an object in one of the four modules', () => {
    expect(spaceUri('spc_1')).toBe('space:spc_1')
    expect(projectUri('spc_1', 'prj_1')).toBe('project:spc_1:prj_1')
    expect(parseUri('space:spc_1')).toEqual({ kind: 'space', space_id: 'spc_1' })
    expect(parseUri('project:spc_1:prj_1')).toEqual({
      kind: 'project',
      space_id: 'spc_1',
      project_id: 'prj_1',
    })
    expect(parseUri('proposal:spc_1:prop_1')).toEqual({
      kind: 'proposal',
      space_id: 'spc_1',
      proposal_id: 'prop_1',
    })
    for (const module of MODULES)
      expect(parseUri(objectUri(module, 'spc_1', 'x_1')), module).toEqual({
        kind: 'object',
        space_id: 'spc_1',
        module,
        object_id: 'x_1',
      })
  })

  it('has the four modules in it, and no fifth', () => {
    expect([...MODULES]).toEqual(['im', 'doc', 'work', 'drive'])
    for (const notAModule of ['wiki', 'calendar', 'chat', 'file', 'docs', 'note', 'user'])
      expect(parseUri(`obj:${notAModule}:spc_1:x_1`), notAModule).toBeNull()
  })

  it('reads an object to its own Space and its own module, whichever comes first', () => {
    // Whatever module it is, the Space is the third part and the object the fourth.
    expect(parseUri('obj:doc:spc_9:doc_1')).toEqual({
      kind: 'object',
      space_id: 'spc_9',
      module: 'doc',
      object_id: 'doc_1',
    })
    expect(parseUri('obj:work:spc_9:w_1')).toMatchObject({ module: 'work', object_id: 'w_1' })
    expect(spaceOf('obj:drive:spc_9:node_1')).toBe('spc_9')
    expect(spaceOf('project:spc_9:prj_1')).toBe('spc_9')
    expect(spaceOf('https://team.example/x')).toBeNull()
    expect(placeOfUri('obj:work:spc_9:w_1', 'spc_0')).toEqual({
      view: 'work',
      space_id: 'spc_9',
      uri: 'obj:work:spc_9:w_1',
    })
  })

  it('has no host in it, and reads the same wherever the Space is kept', () => {
    for (const uri of [
      'space:spc_1',
      'project:spc_1:prj_1',
      'proposal:spc_1:prop_1',
      'obj:im:spc_1:room_1',
    ])
      expect(uri).not.toMatch(/https?:|\.com|:\d{4,}/)
  })

  it('is nothing when it is not one of those', () => {
    for (const notAnAddress of [
      '',
      'space',
      'space:',
      'spc_1',
      'obj:doc:spc_1',
      'obj:doc:spc_1:x_1:more',
      'project:spc_1',
      'proposal:spc_1:p_1:more',
      'space:spc_1:more',
      'obj:doc::x_1',
      'obj::spc_1:x_1',
      'obj:doc:spc_1:',
      'obj:doc:spc 1:x_1',
      `obj:doc:${'s'.repeat(129)}:x_1`,
      `obj:${'d'.repeat(129)}:spc_1:x_1`,
      'https://team.example/platform/v1/objects/doc',
      '#/space/spc_1',
      ' Space:spc_1',
    ])
      expect(parseUri(notAnAddress), notAnAddress).toBeNull()
    // An object's own id is the host's to say: it is read as it was written, and asked of the host as it was read.
    expect(parseUri('obj:doc:spc_1:doc_2026-01-01T00.00.00Z')).toMatchObject({
      object_id: 'doc_2026-01-01T00.00.00Z',
    })
  })
})

describe('where a page is', () => {
  const PLACES: [string, Place][] = [
    ['#/inbox', { view: 'inbox' }],
    ['#/settings', { view: 'settings' }],
    ['#/space/spc_1', { view: 'overview', space_id: 'spc_1' }],
    ['#/space/spc_1/doc/doc_1', { view: 'doc', space_id: 'spc_1', uri: 'obj:doc:spc_1:doc_1' }],
    ['#/space/spc_1/work/w_1', { view: 'work', space_id: 'spc_1', uri: 'obj:work:spc_1:w_1' }],
    // A project is not an object: its address is its own, and its id is what is written.
    ['#/space/spc_1/board/prj_1', { view: 'board', space_id: 'spc_1', uri: 'project:spc_1:prj_1' }],
    ['#/space/spc_1/drive', { view: 'drive', space_id: 'spc_1' }],
    ['#/space/spc_1/drive/folder_1', { view: 'drive', space_id: 'spc_1', node_id: 'folder_1' }],
    ['#/space/spc_1/room/room_1', { view: 'room', space_id: 'spc_1', uri: 'obj:im:spc_1:room_1' }],
    ['#/space/spc_1/migration', { view: 'migration', space_id: 'spc_1' }],
  ]

  it.each(PLACES)('reads %s, and writes it again the same', (hash, place) => {
    expect(placeOfHash(hash)).toEqual(place)
    expect(hashOfPlace(place)).toBe(hash)
    expect(hashOfPlace(placeOfHash(hash))).toBe(hash)
    expect(placeOfHash(hashOfPlace(place))).toEqual(place)
  })

  it('is the inbox when the address says nowhere', () => {
    for (const nowhere of ['', '#', '#/', '#/nowhere', '#/space', '#/space/'])
      expect(placeOfHash(nowhere), nowhere).toEqual({ view: 'inbox' })
    expect(hashOfPlace({ view: 'overview' })).toBe('#/inbox')
    // A page of a Space the page does not have is the Space.
    expect(placeOfHash('#/space/spc_1/elsewhere')).toEqual({ view: 'overview', space_id: 'spc_1' })
    expect(placeOfHash('#/space/spc_1/doc')).toEqual({ view: 'overview', space_id: 'spc_1' })
  })

  it('is read without the slash after the mark, and with letters that had to be written around', () => {
    expect(placeOfHash('#space/spc_1')).toEqual({ view: 'overview', space_id: 'spc_1' })
    expect(placeOfHash('#inbox')).toEqual({ view: 'inbox' })
    expect(hashOfPlace(placeOfHash('#/space/spc_1/doc/a%20b%2Fc'))).toBe(
      '#/space/spc_1/doc/a%20b%2Fc',
    )
    expect(placeOfHash('#/space/spc_1/doc/a%20b%2Fc')).toEqual({
      view: 'doc',
      space_id: 'spc_1',
      uri: 'obj:doc:spc_1:a b/c',
    })
  })

  it('is found from an address, and each kind of address goes to its own page', () => {
    expect(placeOfUri('space:spc_2', 'spc_1')).toEqual({ view: 'overview', space_id: 'spc_2' })
    expect(placeOfUri('project:spc_2:prj_1', 'spc_1')).toEqual({
      view: 'board',
      space_id: 'spc_2',
      uri: 'project:spc_2:prj_1',
    })
    expect(placeOfUri('proposal:spc_2:prop_1', 'spc_1')).toEqual({
      view: 'overview',
      space_id: 'spc_2',
    })
    expect(placeOfUri('obj:doc:spc_2:d_1', 'spc_1')).toEqual({
      view: 'doc',
      space_id: 'spc_2',
      uri: 'obj:doc:spc_2:d_1',
    })
    expect(placeOfUri('obj:work:spc_2:w_1', 'spc_1')).toEqual({
      view: 'work',
      space_id: 'spc_2',
      uri: 'obj:work:spc_2:w_1',
    })
    expect(placeOfUri('obj:im:spc_2:room_1', 'spc_1')).toEqual({
      view: 'room',
      space_id: 'spc_2',
      uri: 'obj:im:spc_2:room_1',
    })
    expect(placeOfUri('obj:drive:spc_2:node_1', 'spc_1')).toEqual({
      view: 'drive',
      space_id: 'spc_2',
      node_id: 'node_1',
    })
    // What is not an address is the Space the page is in.
    expect(placeOfUri('not an address', 'spc_1')).toEqual({ view: 'overview', space_id: 'spc_1' })
  })
})

describe('a link a page may follow', () => {
  it.each([
    'https://example.com/a?b=1&c=2#d',
    'http://127.0.0.1:8080/platform/v1',
    'HTTPS://EXAMPLE.COM/A',
    'mailto:someone@example.com',
    '#/inbox',
    '#',
    '/',
    '/platform-ui/inbox',
    '/a?b=c',
    'obj:doc:spc_1:doc_1',
    'obj:work:spc_1:wrk_1#blk_01HZX0BLOCK00000000000000',
    'space:spc_1',
    'project:spc_1:prj_1',
    'proposal:spc_1:prop_1',
  ])('is %s', (href) => {
    expect(safeHref(href)).toBe(href)
  })

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\0script:alert(1)',
    'jav\u0001ascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'ftp://example.com/f',
    'ws://example.com/x',
    'blob:https://example.com/1',
    'about:blank',
    'chrome://settings',
    '//evil.example/x',
    '\\\\evil.example\\x',
    '\\/evil.example',
    'javascript&colon;alert(1)',
    'javascript&#58;alert(1)',
    'example.com/a',
    'javascript',
    'obj:doc:spc_1',
    'obj:unknown:spc_1:doc_1',
    'obj:doc:spc_1:doc_1#not-a-block',
    '',
  ])('is not %s', (href) => {
    expect(safeHref(href), JSON.stringify(href)).toBeNull()
  })

  it('is nothing where nothing was given', () => {
    expect(safeHref(null)).toBeNull()
    expect(safeHref(undefined)).toBeNull()
  })
})

describe('what a page works out', () => {
  it('is what a person is called by, and the letter and the ground an avatar shows', () => {
    expect(addressOf({ handle: 'nick', home_domain: 'team-a.com' })).toBe('@nick@team-a.com')
    expect(initialsOf('nick')).toBe('N')
    expect(initialsOf('  ')).toBe('?')
    expect(initialsOf('搭档一')).toBe('搭')
    expect(initialsOf('🙂x')).toBe('🙂')
    expect(initialsOf('ß')).toBe('SS')
    for (const id of ['', 'acc_1', 'spc_9', 'a'.repeat(50)]) expect(hueOf(id)).toBe(hueOf(id))
    for (let at = 0; at < 200; at += 1) {
      const ground = hueOf(`acc_${at}`)
      expect(ground).toBeGreaterThanOrEqual(0)
      expect(ground).toBeLessThan(12)
    }
  })

  it.each([
    [0, '0 B'],
    [1, '1 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [100 * 1024, '100 KB'],
    [1024 * 1024, '1.0 MB'],
    [3 * 1024 ** 3, '3.0 GB'],
    [-1, '0 B'],
    [Number.NaN, '0 B'],
    [Number.POSITIVE_INFINITY, '0 B'],
  ])('is a size, %i bytes as %s', (bytes, said) => {
    expect(formatBytes(bytes)).toBe(said)
  })

  it('is how long ago something was, in the few words a list shows', () => {
    const now = Date.parse('2026-01-10T12:00:00.000Z')
    const at = (secondsAgo: number): string => new Date(now - secondsAgo * 1000).toISOString()
    const words = {
      justNow: 'just now',
      minutesAgo: '{{n}} min',
      hoursAgo: '{{n}} h',
      daysAgo: '{{n}} d',
      on: 'on',
    }
    expect(agoOf(at(30), now, words)).toBe('just now')
    expect(agoOf(at(5 * 60), now, words)).toBe('5 min')
    expect(agoOf(at(3 * 3600), now, words)).toBe('3 h')
    expect(agoOf(at(2 * 86400), now, words)).toBe('2 d')
    expect(agoOf(at(8 * 86400), now, words)).toBe('on 2026-01-02')
    expect(agoOf('not a moment', now, words)).toBe('')
    expect(agoOf(null, now, words)).toBe('')
    expect(agoOf(undefined, now, words)).toBe('')
    // Nothing is "in the future" by a clock that is a little behind.
    expect(agoOf(new Date(now + 3600_000).toISOString(), now, words)).toBe('just now')
    expect(momentOf('not a moment')).toBe('')
    expect(momentOf(null)).toBe('')
  })

  it('is at the most 99+, and never a negative count', () => {
    expect(badgeOf(0)).toBe('0')
    expect(badgeOf(99)).toBe('99')
    expect(badgeOf(100)).toBe('99+')
    expect(badgeOf(12_345)).toBe('99+')
  })

  it('is the id a Tag is given from its name, and none for a name without a letter or a digit in it', () => {
    expect(tagIdOf('Dev Team')).toBe('dev-team')
    expect(tagIdOf('  R&D  ')).toBe('r-d')
    expect(tagIdOf('研发 Team')).toBe('team')
    expect(tagIdOf('Team 研发')).toBe('team')
    // Two names in a language that writes none of those letters are not made the same Tag.
    expect(tagIdOf('核心研发')).toBe('')
    expect(tagIdOf('前端')).toBe('')
    expect(tagIdOf('')).toBe('')
    expect(tagIdOf('---')).toBe('')
    // And never longer than a host keeps.
    expect(tagIdOf(`${'a'.repeat(31)}-end`)).toBe('a'.repeat(31))
  })

  it('is the document without what the host writes in front of a block', () => {
    expect(
      withoutBlockMarks(
        '<!-- blk:abc -->\nfirst\n<!-- body_doc:obj:doc:spc_1:d_1 -->\n\n<!-- node:n_1 -->\nsecond',
      ),
    ).toBe('first\n\nsecond')
    // A comment of the person's own, about something else, is theirs and stays.
    expect(withoutBlockMarks('<!-- a note -->\nfirst')).toBe('<!-- a note -->\nfirst')
    expect(withoutBlockMarks('   <!-- blk:abc -->\nfirst')).toBe('first')
  })

  it('is what changed from one text to another', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'del', text: 'b' },
      { op: 'add', text: 'B' },
      { op: 'same', text: 'c' },
    ])
    expect(diffLines('a', 'a')).toEqual([{ op: 'same', text: 'a' }])
    expect(diffLines('a\nb', 'a')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'del', text: 'b' },
    ])
    expect(diffLines('a', 'a\nb')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'add', text: 'b' },
    ])
    expect(diffLines('a\nb\nc', 'b\nc\na')).toEqual([
      { op: 'del', text: 'a' },
      { op: 'same', text: 'b' },
      { op: 'same', text: 'c' },
      { op: 'add', text: 'a' },
    ])
    // Put together again, each side is what it was.
    const before = 'one\ntwo\nthree\nfour\nfive'
    const after = 'zero\none\n2\nthree\nfour\nfive\nsix'
    const read = diffLines(before, after)
    expect(read.filter((line) => line.op !== 'add').map((line) => line.text)).toEqual(
      before.split('\n'),
    )
    expect(read.filter((line) => line.op !== 'del').map((line) => line.text)).toEqual(
      after.split('\n'),
    )
  })
})

describe('a board', () => {
  const item = (item_id: string, status: string, status_category: string): WorkItemView => ({
    uri: `obj:work:spc_1:${item_id}`,
    item_id,
    item_key: `PRJ-${item_id}`,
    project_uri: 'project:spc_1:prj_1',
    body_doc_uri: `obj:doc:spc_1:body_${item_id}`,
    title: item_id,
    status,
    status_category,
    priority: 'p2',
    assignee_ids: [],
    version: 1,
    updated_at: '2026-01-01T00:00:00.000Z',
  })
  const project: ProjectInfoView = {
    uri: 'project:spc_1:prj_1',
    project: {
      project_id: 'prj_1',
      project_key: 'PRJ',
      name: 'Design',
      description: '',
      workflow: {
        initial: 'todo',
        states: [
          { id: 'done', category: 'done' },
          { id: 'in_review', category: 'in_review' },
          { id: 'reviewed', category: 'in_progress' },
          { id: 'todo', category: 'todo' },
          { id: 'in_progress', category: 'in_progress' },
          { id: 'parked', category: 'parking' },
        ],
        transitions: {
          todo: ['in_progress', 'canceled'],
          in_progress: ['in_review', 'done'],
          in_review: ['reviewed', 'done'],
          reviewed: ['done'],
        },
      },
    },
    cycles: [],
    permissions: [],
  }
  const items = [
    item('w_1', 'todo', 'todo'),
    item('w_2', 'in_progress', 'in_progress'),
    item('w_3', 'reviewed', 'in_progress'),
    item('w_4', 'done', 'done'),
  ]

  it('has a column for each of its workflow’s categories, in the order everyone reads them', () => {
    const board = boardOf(project, items)
    expect(board.map((column) => column.category)).toEqual([
      'todo',
      'in_progress',
      'in_review',
      'done',
      // A category the workflow made up goes after the ones everyone knows.
      'parking',
    ])
    expect(board.map((column) => column.states)).toEqual([
      ['todo'],
      ['reviewed', 'in_progress'],
      ['in_review'],
      ['done'],
      ['parked'],
    ])
    expect(board[0]!.items.map((one) => one.item_id)).toEqual(['w_1'])
    expect(board[1]!.items.map((one) => one.item_id)).toEqual(['w_2', 'w_3'])
    expect(board[4]!.items).toEqual([])
    expect(CATEGORIES).toEqual(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'])
  })

  it('says where an item dropped in a column goes, when the workflow lets it go there', () => {
    const board = boardOf(project, items)
    const [todo, inProgress, , done, parking] = board as [
      (typeof board)[0],
      (typeof board)[0],
      (typeof board)[0],
      (typeof board)[0],
      (typeof board)[0],
    ]
    // Where it already is, it stays.
    expect(todo.targetFor(items[0]!)).toBe('todo')
    // The first of the column's states the workflow lets it go to.
    expect(inProgress.targetFor(items[0]!)).toBe('in_progress')
    expect(inProgress.targetFor(items[2]!)).toBe('reviewed')
    expect(done.targetFor(items[1]!)).toBe('done')
    // What the workflow does not let, is not done.
    expect(todo.targetFor(items[3]!)).toBeNull()
    expect(parking.targetFor(items[0]!)).toBeNull()
    expect(todo.targetFor(item('w_9', 'elsewhere', 'todo'))).toBeNull()
  })

  it('is nothing where a project says nothing of a workflow', () => {
    const bare: ProjectInfoView = {
      ...project,
      project: {
        ...project.project,
        workflow: {} as unknown as ProjectInfoView['project']['workflow'],
      },
    }
    expect(boardOf(bare, items)).toEqual([])
    const noStates: ProjectInfoView = {
      ...project,
      project: {
        ...project.project,
        workflow: { initial: 'todo', states: [], transitions: {} },
      },
    }
    expect(boardOf(noStates, items)).toEqual([])
  })
})

describe('the inbox', () => {
  const notice = (
    inbox_id: string,
    category: InboxItemView['category'],
    created_at: string,
  ): InboxItemView => ({
    inbox_id,
    space_id: 'spc_1',
    category,
    event_type: 'something.happened',
    object_uri: 'obj:doc:spc_1:d_1',
    title: inbox_id,
    summary: '',
    actor_id: null,
    payload: {},
    read_at: null,
    created_at,
  })
  const at = (minute: number): string => `2026-01-10T12:${String(minute).padStart(2, '0')}:00.000Z`
  const items = [
    notice('in_a', 'approval', at(3)),
    notice('in_b', 'approval', at(1)),
    notice('in_c', 'assign_mention', at(2)),
    notice('in_d', 'invite_system', at(4)),
  ]
  const ids = (group: { category: string; items: InboxItemView[] }): unknown => [
    group.category,
    group.items.map((one) => one.inbox_id),
  ]

  it('is shown in its groups, newest first', () => {
    expect(groupInbox(items, 'all').map(ids)).toEqual([
      ['approval', ['in_a', 'in_b']],
      ['assign_mention', ['in_c']],
      ['invite_system', ['in_d']],
    ])
    expect(INBOX_FILTERS).toEqual(['all', 'approval', 'assign_mention', 'invite_system'])
  })

  it('is shown as only the group asked for', () => {
    expect(groupInbox(items, 'assign_mention').map(ids)).toEqual([['assign_mention', ['in_c']]])
    expect(groupInbox(items, 'invite_system').map(ids)).toEqual([['invite_system', ['in_d']]])
    expect(groupInbox([], 'all')).toEqual([])
  })
})

describe('what a page holds of a chat', () => {
  const said = (seq: number, actor_id: string, text: string): ChatMessageView => ({
    seq,
    at: `2026-01-10T12:${String(seq % 60).padStart(2, '0')}:00.000Z`,
    actor_id,
    text,
  })
  const room: ChatPageView['room'] = {
    kind: 'group',
    name: 'general',
    host_node_id: 'node_a',
    security_tier: 'tier1_workspace',
  }
  const page = (messages: ChatMessageView[], latest_seq: number | null = null): ChatPageView => ({
    uri: 'obj:im:spc_1:room_1',
    room,
    latest_seq: latest_seq ?? messages.at(-1)?.seq ?? null,
    messages,
  })
  const seqs = (stream: { messages: ChatMessageView[] }): unknown =>
    stream.messages.map((one) => one.seq)

  it('is opened at the end of what the host keeps', () => {
    const stream = chatOpened(page([said(4, 'acc_1', 'Four.'), said(5, 'acc_2', 'Five.')], 5))
    expect(seqs(stream)).toEqual([4, 5])
    expect([stream.read, stream.latest]).toEqual([5, 5])
    // A chat nothing was said in stands nowhere yet.
    expect(chatOpened(page([], null))).toEqual({ room, messages: [], read: 0, latest: null })
  })

  it('takes what came after it, in the order it was said, and holds what it held', () => {
    const first = chatOpened(page([said(3, 'acc_1', 'Three.'), said(4, 'acc_2', 'Four.')]))
    const next = chatFollowed(first, page([said(5, 'acc_1', 'Five.'), said(6, 'acc_3', 'Six.')], 6))
    expect(seqs(next)).toEqual([3, 4, 5, 6])
    expect([next.read, next.latest]).toEqual([6, 6])
    // What was held is the same thing it was.
    expect(next.messages.slice(0, 2)).toEqual(first.messages)
    expect(first.messages).toHaveLength(2)
  })

  it('is not another thing when nothing came', () => {
    const first = chatOpened(page([said(3, 'acc_1', 'Three.')]))
    expect(chatFollowed(first, page([], 3))).toBe(first)
    expect(chatFollowed(first, page([said(3, 'acc_1', 'Three.')]))).toBe(first)
  })

  it('is asked of after where the host says the chat stands, and not only after what was read', () => {
    // Messages 4 and 5 stand in the chat and are told of by no read: taken back, or not this account's to see.
    const stream = chatFollowed(chatOpened(page([said(3, 'acc_1', 'Three.')])), page([], 5))
    expect([stream.read, stream.latest]).toEqual([3, 5])
    expect(chatAskedAfter(stream)).toBe(5)
    expect(chatAskedAfter(chatOpened(page([], null)))).toBe(0)
  })

  it('takes something the page itself said, as the host answered it', () => {
    const stream = chatSaid(
      chatOpened(page([said(3, 'acc_1', 'Three.')])),
      said(4, 'acc_1', 'Four.'),
    )
    expect(seqs(stream)).toEqual([3, 4])
    expect(stream.latest).toBe(4)
    // …unless it was told of already.
    expect(chatSaid(stream, said(4, 'acc_1', 'Four.'))).toBe(stream)
  })
})
