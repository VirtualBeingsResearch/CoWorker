/*
 * A code block with its own tools: the language whose highlighting is
 * drawn, and a way to copy the code. The tools belong to the block they act
 * on, and sit inside its top edge rather than at the end of the page toolbar.
 */
import {
  CODE_BLOCK_LANGUAGES,
  PlatformCodeBlock,
} from '@coworker/platform-core/doc-schema'

export interface CodeBlockToolsOptions {
  labels: {
    language: string
    plain: string
    copy: string
  }
  /** Whether the account may change the language here (not read-only, not suggesting). */
  mayChangeLanguage: () => boolean
}

export function platformCodeBlockExtension(options: CodeBlockToolsOptions) {
  return PlatformCodeBlock.extend({
    addNodeView() {
      return ({ node, editor, getPos }) => {
        let current = node
        const dom = document.createElement('div')
        dom.className = 'pw-code-block'
        const head = document.createElement('div')
        head.className = 'pw-code-block-head'
        head.contentEditable = 'false'
        head.dataset['pwCodeTools'] = ''
        const language = document.createElement('select')
        language.className = 'pw-code-language'
        language.dataset['pwCodeLanguage'] = ''
        language.setAttribute('aria-label', options.labels.language)
        language.title = options.labels.language
        const plain = document.createElement('option')
        plain.value = ''
        plain.textContent = options.labels.plain
        language.appendChild(plain)
        for (const name of CODE_BLOCK_LANGUAGES) {
          const option = document.createElement('option')
          option.value = name
          option.textContent = name
          language.appendChild(option)
        }
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'pw-code-copy'
        copy.dataset['pwCodeCopy'] = ''
        copy.textContent = options.labels.copy
        copy.title = options.labels.copy
        copy.setAttribute('aria-label', options.labels.copy)
        head.append(language, copy)
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        pre.appendChild(code)
        dom.append(head, pre)

        const sync = (): void => {
          const value = typeof current.attrs.language === 'string' ? current.attrs.language : ''
          language.value = value
          language.disabled = !options.mayChangeLanguage()
          code.className = value ? `language-${value}` : ''
        }
        language.addEventListener('change', () => {
          if (!options.mayChangeLanguage()) {
            sync()
            return
          }
          const pos = getPos()
          if (typeof pos !== 'number') return
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...current.attrs,
              language: language.value || null,
            }),
          )
        })
        copy.addEventListener('click', () => {
          const text = current.textContent
          if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).catch(() => undefined)
            return
          }
          const area = document.createElement('textarea')
          area.value = text
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          document.execCommand('copy')
          area.remove()
        })
        const onTransaction = (): void => sync()
        editor.on('transaction', onTransaction)
        sync()
        return {
          dom,
          contentDOM: code,
          update: (updated) => {
            if (updated.type.name !== 'codeBlock') return false
            current = updated
            sync()
            return true
          },
          ignoreMutation: (mutation) => !code.contains(mutation.target),
          destroy: () => {
            editor.off('transaction', onTransaction)
          },
        }
      }
    },
  })
}
