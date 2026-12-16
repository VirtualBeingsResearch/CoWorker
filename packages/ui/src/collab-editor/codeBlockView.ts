/*
 * A code block with its own tools: the language whose highlighting is
 * drawn, the file it is written in, and a way to copy the code. The tools
 * belong to the block they act on, and sit inside its top edge rather than
 * at the end of the page toolbar.
 */
import type { Node as TiptapNode } from '@tiptap/core'

export interface CodeBlockToolsOptions {
  /** The host schema's base code-block extension. */
  base: TiptapNode
  /** Languages the host lowlight instance knows. */
  languages: readonly string[]
  labels: {
    language: string
    filename: string
    plain: string
    copy: string
  }
  /** Whether the account may change the code block's own fields here (not read-only, not suggesting). */
  mayChangeLanguage: () => boolean
}

const FILENAME_MAX = 200

const DISPLAY_LANGUAGES: Record<string, string> = {
  bash: 'Bash',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  css: 'CSS',
  dockerfile: 'Dockerfile',
  go: 'Go',
  html: 'HTML',
  ini: 'INI',
  java: 'Java',
  javascript: 'JavaScript',
  json: 'JSON',
  kotlin: 'Kotlin',
  less: 'Less',
  lua: 'Lua',
  makefile: 'Makefile',
  markdown: 'Markdown',
  objectivec: 'Objective-C',
  perl: 'Perl',
  php: 'PHP',
  powershell: 'PowerShell',
  python: 'Python',
  r: 'R',
  ruby: 'Ruby',
  rust: 'Rust',
  scala: 'Scala',
  scss: 'SCSS',
  shell: 'Shell',
  sql: 'SQL',
  swift: 'Swift',
  typescript: 'TypeScript',
  xml: 'XML',
  yaml: 'YAML',
}

const displayLanguage = (name: string, plain: string): string =>
  name
    ? (DISPLAY_LANGUAGES[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1))
    : plain

const icon = (path: string): SVGSVGElement => {
  const found = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  found.setAttribute('viewBox', '0 0 24 24')
  found.setAttribute('fill', 'none')
  found.setAttribute('stroke', 'currentColor')
  found.setAttribute('stroke-width', '1.7')
  found.setAttribute('stroke-linecap', 'round')
  found.setAttribute('stroke-linejoin', 'round')
  found.setAttribute('aria-hidden', 'true')
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  shape.setAttribute('d', path)
  found.appendChild(shape)
  return found
}

export function platformCodeBlockExtension(options: CodeBlockToolsOptions) {
  return options.base.extend({
    addNodeView() {
      return ({ node, editor, getPos }) => {
        let current = node
        const dom = document.createElement('div')
        dom.className = 'pw-code-block'
        dom.dataset['cwCodeBlock'] = ''
        const head = document.createElement('div')
        head.className = 'pw-code-block-head'
        head.dataset['cwCodeBlockHead'] = ''
        head.contentEditable = 'false'
        head.dataset['pwCodeTools'] = ''
        const meta = document.createElement('span')
        meta.className = 'pw-code-block-meta'
        const actions = document.createElement('span')
        actions.className = 'pw-code-block-actions'
        const languageBox = document.createElement('span')
        languageBox.className = 'pw-code-language'
        const language = document.createElement('select')
        language.className = 'pw-code-language-select'
        language.dataset['pwCodeLanguage'] = ''
        language.setAttribute('aria-label', options.labels.language)
        language.title = options.labels.language
        const plain = document.createElement('option')
        plain.value = ''
        plain.textContent = options.labels.plain
        language.appendChild(plain)
        for (const languageName of options.languages) {
          const option = document.createElement('option')
          option.value = languageName
          option.textContent = displayLanguage(languageName, options.labels.plain)
          language.appendChild(option)
        }
        languageBox.appendChild(language)
        const filename = document.createElement('input')
        filename.type = 'text'
        filename.className = 'pw-code-filename'
        filename.dataset['cwCodeFilename'] = ''
        filename.dataset['pwCodeFilename'] = ''
        filename.maxLength = FILENAME_MAX
        filename.spellcheck = false
        filename.placeholder = options.labels.filename
        filename.setAttribute('aria-label', options.labels.filename)
        filename.title = options.labels.filename
        meta.append(languageBox, filename)
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'pw-btn pw-btn-sm pw-code-copy'
        copy.dataset['pwCodeCopy'] = ''
        copy.title = options.labels.copy
        copy.setAttribute('aria-label', options.labels.copy)
        const copyIcon = document.createElement('span')
        copyIcon.className = 'pw-code-copy-icon'
        copyIcon.appendChild(icon('M9 9h11v11H9zM5 15H4V4h11v1'))
        const copyLabel = document.createElement('span')
        copyLabel.textContent = options.labels.copy
        copy.append(copyIcon, copyLabel)
        actions.append(copy)
        head.append(meta, actions)
        const body = document.createElement('div')
        body.className = 'pw-code-block-body'
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        pre.appendChild(code)
        body.appendChild(pre)
        dom.append(head, body)

        const filenameOf = (): string =>
          typeof current.attrs.filename === 'string' ? current.attrs.filename : ''
        const sync = (): void => {
          const value = typeof current.attrs.language === 'string' ? current.attrs.language : ''
          if (language.value !== value) language.value = value
          const named = filenameOf()
          if (document.activeElement !== filename && filename.value !== named)
            filename.value = named
          const disabled = !options.mayChangeLanguage()
          if (language.disabled !== disabled) language.disabled = disabled
          if (filename.disabled !== disabled) filename.disabled = disabled
          const className = value ? `language-${value}` : ''
          if (code.className !== className) code.className = className
        }
        const setFilename = (next: string): void => {
          if (!options.mayChangeLanguage()) {
            sync()
            return
          }
          const value = next.replace(/[\r\n]+/g, ' ').slice(0, FILENAME_MAX)
          if (value === filenameOf()) return
          const pos = getPos()
          if (typeof pos !== 'number') return
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...current.attrs,
              filename: value || null,
            }),
          )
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
        filename.addEventListener('input', () => {
          const value = filename.value.replace(/[\r\n]+/g, ' ').slice(0, FILENAME_MAX)
          if (value !== filename.value) filename.value = value
          setFilename(value)
        })
        filename.addEventListener('blur', () => {
          const value = filename.value.trim()
          if (value !== filename.value) filename.value = value
          setFilename(value)
        })
        filename.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            filename.blur()
          } else if (event.key === 'Escape') {
            filename.value = filenameOf()
            filename.blur()
          }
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
          stopEvent: (event) => event.target instanceof Node && head.contains(event.target),
          ignoreMutation: (mutation) => !code.contains(mutation.target),
          destroy: () => {
            editor.off('transaction', onTransaction)
          },
        }
      }
    },
  })
}
