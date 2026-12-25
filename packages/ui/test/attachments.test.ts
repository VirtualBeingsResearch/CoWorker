import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AttachmentChip,
  AttachmentPicker,
  PendingAttachments,
  formatAttachmentSize,
  hasOversizeAttachments,
  type PendingAttachment,
} from '../src/patterns/AttachmentPicker.js'
import { AttachmentStrip } from '../src/patterns/AttachmentStrip.js'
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
  it('renders chips with a badge, a truncated name, a size, and a named icon removal', () => {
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
    expect(html).toContain('title="notes.txt"')
    expect(html).toContain('>TXT</span>')
    expect(html).toContain('10 B')
    expect(html).toContain('aria-label="移除 notes.txt"')
    expect(html).toContain('×')
    expect(html).not.toContain('data-oversize')
    expect(html).not.toContain('role="alert"')
  })

  it('marks the offending entries and renders the oversize alert past the limit', () => {
    const oversize = renderToStaticMarkup(
      createElement(PendingAttachments, {
        entries: [entry('big.bin', 200_000), entry('small.txt', 10, 1)],
        onRemove: () => {},
        removeLabel: (file) => file.name,
        maxBytes: 100,
        sizeError: 'A selected file exceeds the limit.',
      }),
    )
    expect(oversize).toContain('data-oversize="true"')
    expect(oversize).toContain('role="alert"')
    expect(oversize).toContain('A selected file exceeds the limit.')
    expect(oversize).toContain('195 KB')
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

describe('AttachmentChip markup', () => {
  it('renders the badge, the hovered full name, and the size inside a strip item', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentStrip, {
        layout: 'grid',
        children: createElement(AttachmentChip, { name: 'usage.csv', size: 4300 }),
      }),
    )
    expect(html).toContain('<ul role="list"')
    expect(html).toContain('title="usage.csv"')
    expect(html).toContain('>CSV</span>')
    expect(html).toContain('4.2 KB')
    expect(html).not.toContain('aria-label')
  })

  it('appends actions after the size and accepts an extra class', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentChip, {
        name: 'movie.mp4',
        size: 2_500_000,
        className: 'extra',
        actions: createElement('a', { href: '/movie.mp4', download: 'movie.mp4' }, '下载'),
      }),
    )
    expect(html).toMatch(/class="[^"]*extra"/)
    expect(html).toContain('2.4 MB')
    expect(html).toContain('<a href="/movie.mp4" download="movie.mp4">下载</a>')
  })
})

describe('formatAttachmentSize', () => {
  it('renders bytes as-is and tiers larger sizes to one decimal', () => {
    expect(formatAttachmentSize(0)).toBe('0 B')
    expect(formatAttachmentSize(1023)).toBe('1023 B')
    expect(formatAttachmentSize(1024)).toBe('1 KB')
    expect(formatAttachmentSize(4300)).toBe('4.2 KB')
    expect(formatAttachmentSize(2_500_000)).toBe('2.4 MB')
    expect(formatAttachmentSize(2_077_158)).toBe('2 MB')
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
