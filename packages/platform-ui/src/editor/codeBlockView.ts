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
  name ? (DISPLAY_LANGUAGES[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1)) : plain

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
        const title = document.createElement('span')
        title.className = 'pw-code-block-title'
        const mark = document.createElement('span')
        mark.className = 'pw-code-block-icon'
        mark.appendChild(icon('M8 6l-4 6 4 6M16 6l4 6-4 6M13 4l-2 16'))
        const name = document.createElement('span')
        name.className = 'pw-code-block-language-label'
        title.append(mark, name)
        const actions = document.createElement('span')
        actions.className = 'pw-code-block-actions'
        const language = document.createElement('select')
        language.className = 'pw-select pw-code-language'
        language.dataset['pwCodeLanguage'] = ''
        language.setAttribute('aria-label', options.labels.language)
        language.title = options.labels.language
        const plain = document.createElement('option')
        plain.value = ''
        plain.textContent = options.labels.plain
        language.appendChild(plain)
        for (const languageName of CODE_BLOCK_LANGUAGES) {
          const option = document.createElement('option')
          option.value = languageName
          option.textContent = displayLanguage(languageName, options.labels.plain)
          language.appendChild(option)
        }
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
        actions.append(language, copy)
        head.append(title, actions)
        const body = document.createElement('div')
        body.className = 'pw-code-block-body'
        const gutter = document.createElement('div')
        gutter.className = 'pw-code-gutter'
        gutter.dataset['pwCodeGutter'] = ''
        gutter.setAttribute('aria-hidden', 'true')
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        pre.appendChild(code)
        body.append(gutter, pre)
        dom.append(head, body)

        const sync = (): void => {
          const value = typeof current.attrs.language === 'string' ? current.attrs.language : ''
          if (language.value !== value) language.value = value
          const disabled = !options.mayChangeLanguage()
          if (language.disabled !== disabled) language.disabled = disabled
          const label = displayLanguage(value, options.labels.plain)
          if (name.textContent !== label) name.textContent = label
          const className = value ? `language-${value}` : ''
          if (code.className !== className) code.className = className
          const lines = current.textContent.split('\n').length
          const numbers = Array.from({ length: lines }, (_, at) => String(at + 1)).join('\n')
          if (gutter.textContent !== numbers) gutter.textContent = numbers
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
          stopEvent: (event) =>
            event.target instanceof Node && head.contains(event.target),
          ignoreMutation: (mutation) => !code.contains(mutation.target),
          destroy: () => {
            editor.off('transaction', onTransaction)
          },
        }
      }
    },
  })
}
