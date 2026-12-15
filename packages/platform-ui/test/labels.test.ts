/**
 * What the host calls things — a state, a priority, a kind of work — in the
 * words of the page when it has them, and as the host wrote them when it does
 * not: a state a project made up is its own, and is not translated into
 * something it is not.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { stateCalled, stateName, statesOf } from '@coworker/ui/platform'
import { translatorOf } from '../src/strings.js'
import { getLocale, setLocale } from './support/i18n.js'

const tr = () => translatorOf(getLocale())

describe('the name of what the host calls something', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is what a project calls a state it made up, and the page’s word for one it calls nothing', () => {
    setLocale('zh-CN')
    const states = statesOf(tr(), {
      initial: 'triage',
      states: [
        { id: 'triage', category: 'todo' },
        { id: 'qa', category: 'in_progress', name: '  质检  ' },
        { id: 'done', category: 'done', name: '已上线' },
        { id: 'ship', category: 'done', name: '   ' },
        // A state whose id spells a priority is still a state, and is not called by the priority's word.
        { id: 'p2', category: 'todo' },
      ],
      transitions: {},
    })
    expect(states).toEqual([
      { id: 'triage', category: 'todo', label: 'triage' },
      { id: 'qa', category: 'in_progress', label: '质检' },
      { id: 'done', category: 'done', label: '已上线' },
      { id: 'ship', category: 'done', label: 'ship' },
      { id: 'p2', category: 'todo', label: 'p2' },
    ])
    // An item's state is said as its project says it, and as the page does when it is not among them.
    expect(stateCalled(tr(), states, 'qa')).toBe('质检')
    expect(stateCalled(tr(), states, 'backlog')).toBe('待处理')
    expect(stateCalled(tr(), states, 'elsewhere')).toBe('elsewhere')
    // The page's own states, for a project that says nothing more of them.
    expect(statesOf(tr(), undefined)).toEqual([])
    expect(
      statesOf(tr(), {
        initial: 'todo',
        states: [{ id: 'todo', category: 'todo' }],
        transitions: {},
      }),
    ).toEqual([{ id: 'todo', category: 'todo', label: '待办' }])
  })

  it('is the page’s own word, in the language being read', () => {
    setLocale('zh-CN')
    expect(stateName(tr(), 'in_progress')).toBe('进行中')
    expect(stateName(tr(), 'p2')).toBe('P2')
    expect(stateName(tr(), 'task')).toBe('任务')
    setLocale('en')
    expect(stateName(tr(), 'in_progress')).toBe('In progress')
    expect(stateName(tr(), 'task')).toBe('Task')
  })

  it('is what the host wrote, when the page has no word for it', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      expect(stateName(tr(), 'awaiting_design_review')).toBe('awaiting_design_review')
      expect(stateName(tr(), '')).toBe('')
      expect(stateName(tr(), 'platform.ui.nav.inbox')).toBe('platform.ui.nav.inbox')
    }
  })
})
