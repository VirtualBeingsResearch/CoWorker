/*
 * The headings of the document being read, as a table of contents. It is
 * read from the editor itself, so it follows every change as it is made;
 * choosing one scrolls to it, and the one at the top of the view is marked.
 */
import { pwClass } from '../classes.js'
import { useEffect, useRef, useState } from 'react'
import { useTr } from '../../i18n.js'
import { Button } from '../../primitives/index.js'

interface Heading {
  level: number
  text: string
  element: HTMLElement
}

function useDocOutline(): { headings: Heading[]; active: number } {
  const [headings, setHeadings] = useState<Heading[]>([])
  const [active, setActive] = useState(0)
  const headingsRef = useRef<Heading[]>([])

  useEffect(() => {
    const root = document.querySelector<HTMLElement>(
      `.${pwClass('pw-page')}[data-pw-page="doc"] .ProseMirror`,
    )
    if (!root) return
    const read = (): void => {
      const found: Heading[] = []
      for (const element of root.querySelectorAll<HTMLElement>('h1, h2, h3')) {
        const text = (element.textContent ?? '').trim()
        if (!text) continue
        found.push({
          level: element.tagName === 'H1' ? 1 : element.tagName === 'H2' ? 2 : 3,
          text,
          element,
        })
      }
      headingsRef.current = found
      setHeadings(found)
    }
    read()
    const observer = new MutationObserver(read)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    const onScroll = (): void => {
      let index = 0
      const all = headingsRef.current
      for (let at = 0; at < all.length; at += 1) {
        if (all[at]!.element.getBoundingClientRect().top <= 140) index = at
        else break
      }
      setActive(index)
    }
    window.addEventListener('scroll', onScroll, true)
    onScroll()
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [])

  return { headings, active }
}

export function DocOutline() {
  const tr = useTr()
  const { headings, active } = useDocOutline()
  if (!headings.length)
    return (
      <p className={pwClass('pw-muted pw-outline-empty')}>{tr('platform.ui.doc.outlineEmpty')}</p>
    )
  return (
    <nav
      className={pwClass('pw-outline')}
      aria-label={tr('platform.ui.doc.outline')}
      data-pw-outline-nav
    >
      {headings.map((heading, at) => (
        <Button
          variant="plain"
          key={`${at}-${heading.text}`}
          type="button"
          className={pwClass(
            `pw-outline-item pw-outline-${heading.level}${at === active ? ' is-on' : ''}`,
          )}
          data-cw-outline-item
          aria-current={at === active ? 'location' : undefined}
          data-pw-outline-item={at}
          onClick={() => heading.element.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        >
          {heading.text}
        </Button>
      ))}
    </nav>
  )
}
