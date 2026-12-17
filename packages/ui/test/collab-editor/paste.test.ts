import { describe, expect, it } from 'vitest'
import { looksLikeMarkdown } from '@coworker/ui/collab-editor'

describe('when a plain-text paste is Markdown', () => {
  it.each([
    '# 标题\n正文',
    '- 一\n- 二',
    '1. 甲\n2. 乙',
    '- [ ] 待办\n- [x] 完成',
    '> 引用\n> 第二行',
    '```ts\nconst a = 1\n```',
    '| 列一 | 列二 |\n| --- | --- |\n| a | b |',
  ])('reads multi-line blocks: %s', (text) => {
    expect(looksLikeMarkdown(text)).toBe(true)
  })

  it.each([
    '普通的一句话',
    '# 只有一行标题',
    '- 一行列表',
    '第一行\n第二行',
    '正文里有 *星号* 和 [链接](https://example.test)',
    '',
  ])('leaves anything else alone: %s', (text) => {
    expect(looksLikeMarkdown(text)).toBe(false)
  })
})
