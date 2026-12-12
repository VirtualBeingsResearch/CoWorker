/**
 * What the host calls things — a state, a priority, a kind of work — in the
 * words of the page when it has them, and as the host wrote them when it does
 * not: a state a project made up is its own, and is not translated into
 * something it is not.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { stateName } from '../src/ui/labels.js'
import { setLocale } from '../src/strings.js'

describe('the name of what the host calls something', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is the page’s own word, in the language being read', () => {
    setLocale('zh-CN')
    expect(stateName('in_progress')).toBe('进行中')
    expect(stateName('p2')).toBe('P2')
    expect(stateName('task')).toBe('任务')
    setLocale('en')
    expect(stateName('in_progress')).toBe('In progress')
    expect(stateName('task')).toBe('Task')
  })

  it('is what the host wrote, when the page has no word for it', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      expect(stateName('awaiting_design_review')).toBe('awaiting_design_review')
      expect(stateName('')).toBe('')
      expect(stateName('platform.ui.nav.inbox')).toBe('platform.ui.nav.inbox')
    }
  })
})
