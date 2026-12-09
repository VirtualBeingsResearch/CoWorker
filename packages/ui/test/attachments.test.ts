import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AttachmentPicker,
  PendingAttachments,
  hasOversizeAttachments,
  type PendingAttachment,
} from '../src/patterns/AttachmentPicker.js'
import { FileInput } from '../src/primitives/FileInput.js'

function entry(name: string, size: number, key = 0): PendingAttachment {
  return { key, file: new File([new Uint8Array(size)], name) }
}

describe('hasOversizeAttachments', () => {
  it('flags only entries beyond the byte limit', () => {
    const entries = [entry('a.txt', 10, 1), entry('b.bin', 20, 2)]
    expect(hasOversizeAttachments(entries, 20)).toBe(false)
    expect(hasOversizeAttachments(entries, 19)).toBe(true)
  })
})

describe('AttachmentPicker markup', () => {
  it('renders a hidden picker input and the trigger button', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentPicker, { label: '添加附件', accept: '.txt', onAdd: () => {} }),
    )
    expect(html).toContain('type="file"')
    expect(html).toContain('hidden=""')
    expect(html).toContain('multiple=""')
    expect(html).toContain('accept=".txt"')
    expect(html).toContain('type="button"')
    expect(html).toContain('添加附件')
  })

  it('disables the trigger and the input while the page is busy', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentPicker, { label: 'x', disabled: true, onAdd: () => {} }),
    )
    expect(html).toContain('disabled=""')
  })
})

describe('PendingAttachments markup', () => {
  it('lists entries with removable rows and stays quiet within the limit', () => {
    const html = renderToStaticMarkup(
      createElement(PendingAttachments, {
        entries: [entry('notes.txt', 10, 1)],
        onRemove: () => {},
        removeLabel: (file) => `移除 ${file.name}`,
        maxBytes: 100,
        sizeError: '超限提示',
      }),
    )
    expect(html).toContain('notes.txt')
    expect(html).toContain('移除 notes.txt')
    expect(html).not.toContain('role="alert"')
  })

  it('renders the oversize alert past the limit and hides empty lists', () => {
    const oversize = renderToStaticMarkup(
      createElement(PendingAttachments, {
        entries: [entry('big.bin', 200)],
        onRemove: () => {},
        removeLabel: (file) => file.name,
        maxBytes: 100,
        sizeError: 'A selected file exceeds the limit.',
      }),
    )
    expect(oversize).toContain('role="alert"')
    expect(oversize).toContain('A selected file exceeds the limit.')
    const empty = renderToStaticMarkup(
      createElement(PendingAttachments, {
        entries: [],
        onRemove: () => {},
        removeLabel: (file) => file.name,
        maxBytes: 100,
        sizeError: 'no',
      }),
    )
    expect(empty).not.toContain('<ul')
  })
})

describe('FileInput markup', () => {
  it('keeps the native form contract and shows only the trigger before a choice', () => {
    const html = renderToStaticMarkup(
      createElement(FileInput, {
        name: 'backup',
        accept: '.cwim',
        required: true,
        browseLabel: '选择文件',
      }),
    )
    expect(html).toContain('data-cw-file-input')
    expect(html).toContain('type="file"')
    expect(html).toContain('hidden=""')
    expect(html).toContain('name="backup"')
    expect(html).toContain('accept=".cwim"')
    expect(html).toContain('required=""')
    expect(html).toContain('type="button"')
    expect(html).toContain('选择文件')
  })
})
