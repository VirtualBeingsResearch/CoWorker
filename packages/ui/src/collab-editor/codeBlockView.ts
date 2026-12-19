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
let languageMenuSequence = 0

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
        const language = document.createElement('button')
        language.type = 'button'
        language.className = 'pw-code-language-select'
        language.dataset['pwCodeLanguage'] = ''
        language.dataset['cwValue'] = ''
        language.setAttribute('aria-haspopup', 'listbox')
        language.setAttribute('aria-expanded', 'false')
        language.setAttribute('aria-label', options.labels.language)
        language.title = options.labels.language
        language.textContent = options.labels.plain
        const languageEntries = [
          { value: '', label: options.labels.plain },
          ...options.languages.map((languageName) => ({
            value: languageName,
            label: displayLanguage(languageName, options.labels.plain),
          })),
        ]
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
        copy.className = 'pw-code-copy'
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
        const languageMenuSeed = ++languageMenuSequence
        let languageMenu: HTMLDivElement | null = null
        let languageMenuOpen = false
        let languageActiveIndex = 0
        let languageOptionEls: HTMLDivElement[] = []
        let languageOptionsBox: HTMLDivElement | null = null
        const languageValue = (): string =>
          typeof current.attrs.language === 'string' ? current.attrs.language : ''

        function outsideLanguage(event: Event): void {
          const target = event.target
          if (!(target instanceof Node)) return
          if (language.contains(target) || languageMenu?.contains(target)) return
          closeLanguageMenu()
        }
        function closeLanguageMenuOnWindowChange(): void {
          closeLanguageMenu()
        }
        function closeLanguageMenuOnWindowScroll(event: Event): void {
          if (event.target instanceof Node && languageMenu?.contains(event.target)) return
          closeLanguageMenu()
        }
        function closeLanguageMenu(): void {
          if (!languageMenuOpen) return
          languageMenuOpen = false
          languageMenu?.remove()
          languageMenu = null
          languageOptionsBox = null
          languageOptionEls = []
          language.setAttribute('aria-expanded', 'false')
          language.removeAttribute('aria-controls')
          language.removeAttribute('aria-activedescendant')
          document.removeEventListener('pointerdown', outsideLanguage, true)
          document.removeEventListener('focusin', outsideLanguage, true)
          window.removeEventListener('resize', closeLanguageMenuOnWindowChange)
          window.removeEventListener('scroll', closeLanguageMenuOnWindowScroll, true)
        }
        function setLanguageActive(index: number): void {
          if (!languageMenuOpen) return
          languageActiveIndex = Math.min(languageOptionEls.length - 1, Math.max(0, index))
          languageOptionEls.forEach((option, at) => {
            if (at === languageActiveIndex) option.setAttribute('data-cw-active', '')
            else option.removeAttribute('data-cw-active')
          })
          const active = languageOptionEls[languageActiveIndex]
          if (!active) return
          language.setAttribute('aria-activedescendant', active.id)
          const box = languageOptionsBox
          if (!box) return
          const top = active.offsetTop
          const bottom = top + active.offsetHeight
          if (top < box.scrollTop) box.scrollTop = top
          else if (bottom > box.scrollTop + box.clientHeight)
            box.scrollTop = bottom - box.clientHeight
        }
        function chooseLanguage(next: string): void {
          closeLanguageMenu()
          if (!options.mayChangeLanguage()) {
            sync()
            language.focus()
            return
          }
          const pos = getPos()
          if (typeof pos !== 'number') {
            language.focus()
            return
          }
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...current.attrs,
              language: next || null,
            }),
          )
          language.focus()
        }
        function openLanguageMenu(): void {
          if (languageMenuOpen || language.disabled) return
          const selected = languageValue()
          languageMenuOpen = true
          const menu = document.createElement('div')
          languageMenu = menu
          menu.className = 'pw-code-language-menu'
          menu.id = `pw-code-language-menu-${languageMenuSeed}`
          menu.dataset['cwCodeLanguageMenu'] = ''
          menu.dataset['cwScroll'] = 'overlay'
          menu.setAttribute('role', 'listbox')
          menu.setAttribute('aria-label', options.labels.language)
          const optionsBox = document.createElement('div')
          optionsBox.className = 'pw-code-language-options'
          languageOptionsBox = optionsBox
          menu.appendChild(optionsBox)
          languageOptionEls = languageEntries.map((entry, index) => {
            const option = document.createElement('div')
            option.className = 'pw-code-language-option'
            option.id = `${menu.id}-option-${index}`
            option.setAttribute('role', 'option')
            option.setAttribute('aria-selected', String(entry.value === selected))
            option.dataset['value'] = entry.value
            option.textContent = entry.label
            option.addEventListener('pointermove', () => setLanguageActive(index))
            option.addEventListener('pointerdown', (event) => event.preventDefault())
            option.addEventListener('click', () => chooseLanguage(entry.value))
            optionsBox.appendChild(option)
            return option
          })
          const host = language.closest('[data-cw-editor]') ?? document.body
          host.appendChild(menu)
          const rect = language.getBoundingClientRect()
          menu.style.left = `${Math.max(8, rect.left)}px`
          menu.style.top = `${rect.bottom + 4}px`
          menu.style.minWidth = `${Math.max(rect.width, 160)}px`
          const menuRect = menu.getBoundingClientRect()
          if (menuRect.right > window.innerWidth - 8)
            menu.style.left = `${Math.max(8, window.innerWidth - 8 - menuRect.width)}px`
          if (menuRect.bottom > window.innerHeight - 8)
            menu.style.top = `${Math.max(8, rect.top - menuRect.height - 4)}px`
          language.setAttribute('aria-expanded', 'true')
          language.setAttribute('aria-controls', menu.id)
          document.addEventListener('pointerdown', outsideLanguage, true)
          document.addEventListener('focusin', outsideLanguage, true)
          window.addEventListener('resize', closeLanguageMenuOnWindowChange)
          window.addEventListener('scroll', closeLanguageMenuOnWindowScroll, true)
          const initial = languageEntries.findIndex((entry) => entry.value === selected)
          setLanguageActive(initial < 0 ? 0 : initial)
        }
        const sync = (): void => {
          const value = languageValue()
          if (language.dataset['cwValue'] !== value) language.dataset['cwValue'] = value
          const label = displayLanguage(value, options.labels.plain)
          if (language.textContent !== label) language.textContent = label
          const named = filenameOf()
          if (document.activeElement !== filename && filename.value !== named)
            filename.value = named
          const disabled = !options.mayChangeLanguage()
          if (language.disabled !== disabled) language.disabled = disabled
          if (disabled) closeLanguageMenu()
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
        language.addEventListener('click', () => {
          if (languageMenuOpen) closeLanguageMenu()
          else openLanguageMenu()
        })
        language.addEventListener('keydown', (event) => {
          if (!languageMenuOpen) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              openLanguageMenu()
            }
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeLanguageMenu()
            return
          }
          if (event.key === 'Tab') {
            closeLanguageMenu()
            return
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            setLanguageActive(languageActiveIndex + (event.key === 'ArrowDown' ? 1 : -1))
            return
          }
          if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault()
            event.stopPropagation()
            setLanguageActive(event.key === 'Home' ? 0 : languageOptionEls.length - 1)
            return
          }
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            const entry = languageEntries[languageActiveIndex]
            if (entry) chooseLanguage(entry.value)
          }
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
            closeLanguageMenu()
            editor.off('transaction', onTransaction)
          },
        }
      }
    },
  })
}
