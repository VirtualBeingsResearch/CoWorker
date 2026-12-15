/*
 * The node view of an image in a document: it asks the page for the bytes as
 * the account and draws a blob URL, never the address the document names.
 * Until the bytes arrive it is a quiet placeholder; when the account may not
 * see them it is a lock, and when the fetch fails there is a retry.
 */
import type { Node as TiptapNode } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'

export type ImageLoadResult =
  | { status: 'ok'; url: string }
  | { status: 'forbidden' }
  | { status: 'missing' }
  | { status: 'failed' }

export interface ImageViewOptions {
  /** The host schema's base image node extension. */
  base: TiptapNode
  loadImage(uri: string): Promise<ImageLoadResult>
  releaseImage(uri: string): void
  labels: {
    loading: string
    locked: string
    missing: string
    failed: string
    retry: string
  }
}

export function platformImageExtension(options: ImageViewOptions) {
  return options.base.extend({
    addNodeView() {
      return ({ node }) => {
        let current = node
        let currentUri: string | null = null
        let generation = 0
        let destroyed = false
        const dom = document.createElement('figure')
        dom.className = 'pw-image-node'
        dom.dataset['platformImage'] = ''
        const frame = document.createElement('div')
        frame.className = 'pw-image-frame'
        const caption = document.createElement('figcaption')
        caption.className = 'pw-image-caption'
        dom.append(frame, caption)

        const uriOf = (of: PMNode): string | null =>
          typeof of.attrs.drive_uri === 'string' && of.attrs.drive_uri ? of.attrs.drive_uri : null
        const altOf = (): string => (typeof current.attrs.alt === 'string' ? current.attrs.alt : '')
        const syncCaption = (): void => {
          caption.textContent =
            typeof current.attrs.caption === 'string' ? current.attrs.caption : ''
          caption.hidden = !caption.textContent
        }
        const message = (state: string, text: string, retry?: () => void): void => {
          frame.dataset.state = state
          frame.replaceChildren()
          const box = document.createElement('div')
          box.className = 'pw-image-placeholder'
          box.dataset['pwImageState'] = state
          const mark = document.createElement('span')
          mark.className = 'pw-image-lock'
          mark.setAttribute('aria-hidden', 'true')
          mark.textContent = state === 'locked' || state === 'missing' ? '🔒' : '!'
          const label = document.createElement('span')
          label.textContent = text
          box.append(mark, label)
          if (retry) {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = 'pw-image-retry'
            button.dataset['pwImageRetry'] = ''
            button.textContent = options.labels.retry
            button.addEventListener('mousedown', (event) => event.preventDefault())
            button.addEventListener('click', () => retry())
            box.appendChild(button)
          }
          frame.appendChild(box)
        }
        const start = (uri: string | null): void => {
          generation += 1
          if (currentUri) options.releaseImage(currentUri)
          currentUri = uri
          syncCaption()
          if (!uri) {
            message('missing', options.labels.missing)
            return
          }
          message('loading', options.labels.loading)
          const token = generation
          void options
            .loadImage(uri)
            .then((result) => {
              if (destroyed || token !== generation) return
              if (result.status === 'ok') {
                frame.dataset.state = 'ok'
                frame.replaceChildren()
                const img = document.createElement('img')
                img.alt = altOf()
                img.loading = 'lazy'
                img.draggable = false
                if (typeof current.attrs.width === 'number')
                  img.style.width = `${current.attrs.width}px`
                img.src = result.url
                frame.appendChild(img)
              } else if (result.status === 'forbidden') {
                message('locked', options.labels.locked)
              } else if (result.status === 'missing') {
                message('missing', options.labels.missing)
              } else {
                message('failed', options.labels.failed, () => start(currentUri))
              }
            })
            .catch(() => {
              if (destroyed || token !== generation) return
              message('failed', options.labels.failed, () => start(currentUri))
            })
        }
        start(uriOf(current))
        return {
          dom,
          update: (updated: PMNode) => {
            if (updated.type.name !== 'platformImage') return false
            current = updated
            const uri = uriOf(updated)
            if (uri !== currentUri) start(uri)
            else {
              syncCaption()
              const img = frame.querySelector('img')
              if (img) img.alt = altOf()
            }
            return true
          },
          destroy: () => {
            destroyed = true
            generation += 1
            if (currentUri) {
              options.releaseImage(currentUri)
              currentUri = null
            }
          },
        }
      }
    },
  })
}
