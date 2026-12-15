/*
 * What arrives from the clipboard, read before the editor takes it.
 *
 * Plain text that is clearly written as block Markdown is read as the blocks
 * it says; any other plain text is left to the browser's own paste. HTML is
 * read into the few kinds of element the schema has, with scripts, styles,
 * event handlers, external images and every other kind of element taken out.
 */

/** Whether a plain-text clipboard holds a multi-line Markdown block a person meant to paste as Markdown. */
export function looksLikeMarkdown(text: string): boolean {
  if (!text.includes('\n')) return false
  if (/(^|\n)(?:#{1,6}\s|[-+*]\s(?:\[[ xX]\]\s)?|\d{1,9}[.)]\s|>\s?|```|~~~)/.test(text))
    return true
  return /(^|\n)\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*(\n|$)/.test(text)
}

const ALLOWED_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'CODE',
  'STRONG',
  'B',
  'EM',
  'I',
  'S',
  'STRIKE',
  'DEL',
  'U',
  'A',
  'HR',
  'BR',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'TH',
  'TD',
  'DIV',
  'SPAN',
])

const DROPPED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'LINK',
  'META',
  'SVG',
  'MATH',
  'NOSCRIPT',
  'TEMPLATE',
  'IMG',
  'PICTURE',
  'VIDEO',
  'AUDIO',
  'CANVAS',
])

const ALLOWED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  A: new Set(['href']),
  UL: new Set(['data-type']),
  LI: new Set(['data-type', 'data-checked']),
  OL: new Set(['start']),
  TD: new Set(['colspan', 'rowspan']),
  TH: new Set(['colspan', 'rowspan']),
  PRE: new Set(['data-language']),
  CODE: new Set(['class']),
}

/** HTML pasted into the editor, kept only as the elements and attributes the schema can hold. */
export function sanitizePastedHtml(html: string, allowedHref: (href: string) => boolean): string {
  const template = document.createElement('template')
  template.innerHTML = html
  const clean = (parent: Node): void => {
    for (const child of [...parent.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) continue
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.remove()
        continue
      }
      const element = child as HTMLElement
      const tag = element.tagName.toUpperCase()
      if (DROPPED_TAGS.has(tag)) {
        element.remove()
        continue
      }
      clean(element)
      if (!ALLOWED_TAGS.has(tag)) {
        const fragment = document.createDocumentFragment()
        while (element.firstChild) fragment.appendChild(element.firstChild)
        element.replaceWith(fragment)
        continue
      }
      const allowed = ALLOWED_ATTRS[tag]
      for (const attribute of [...element.attributes]) {
        const name = attribute.name.toLowerCase()
        if (name.startsWith('on') || name === 'style') {
          element.removeAttribute(attribute.name)
          continue
        }
        if (!allowed?.has(name)) {
          element.removeAttribute(attribute.name)
          continue
        }
        if (name === 'href' && !allowedHref(attribute.value.trim()))
          element.removeAttribute(attribute.name)
      }
    }
  }
  clean(template.content)
  return template.innerHTML
}
