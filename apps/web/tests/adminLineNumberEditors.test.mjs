import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const component = await readFile(
  new URL('../../../packages/ui/src/patterns/CodeEditorField.tsx', import.meta.url),
  'utf8',
)
const editorCss = await readFile(
  new URL('../../../packages/ui/src/patterns/CodeEditorField.module.css', import.meta.url),
  'utf8',
)
const foundationCss = await readFile(
  new URL('../src/admin/styles/foundation.css', import.meta.url),
  'utf8',
)
const formControlsCss = await readFile(
  new URL('../src/admin/styles/form-controls.css', import.meta.url),
  'utf8',
)
const modelsCss = await readFile(
  new URL('../src/admin/styles/models-page.css', import.meta.url),
  'utf8',
)
const wrapper = await readFile(
  new URL('../src/admin/LineNumberTextarea.tsx', import.meta.url),
  'utf8',
)
const models = await readFile(new URL('../src/admin/AdminModelsPage.tsx', import.meta.url), 'utf8')
const forms = await readFile(
  new URL('../src/admin/ConfigurationFields.tsx', import.meta.url),
  'utf8',
)
const people = await readFile(new URL('../src/admin/AdminPeoplePage.tsx', import.meta.url), 'utf8')
const content = await readFile(
  new URL('../src/admin/AdminContentPage.tsx', import.meta.url),
  'utf8',
)
const channelAccess = await readFile(
  new URL('../src/admin/settings/panels/ChannelAccessSettingsPanel.tsx', import.meta.url),
  'utf8',
)
// The System Prompt template editor is shared by the main line's and a sprite's identity page.
const promptEditor = await readFile(
  new URL('../src/admin/PromptTemplateEditor.tsx', import.meta.url),
  'utf8',
)

test('the shared line editor marks blank lines and keeps its gutter synchronized', () => {
  assert.match(component, /text \? lines\.filter\(\(line\) => !line\.trim\(\)\)\.length : 0/)
  assert.match(component, /data-blank=\{!line\.trim\(\) \|\| undefined\}/)
  assert.match(component, /gutter\.current\.scrollTop = event\.currentTarget\.scrollTop/)
  assert.match(wrapper, /\{\{lines\}\} 行 · \{\{blank\}\} 个空白行|identity\.lines_lines_blank_blank_lines/)
})

test('the shared line editor keeps its gutter compact', () => {
  assert.match(editorCss, /\.editor \{[^}]*grid-template-columns: auto minmax\(0, 1fr\);/s)
  assert.match(
    editorCss,
    /\.gutter \{[^}]*min-width: 20px;[^}]*padding: var\(--line-number-padding-y, 10px\) 4px;/s,
  )
})

test('line-oriented administration fields use the shared editor', () => {
  assert.match(models, /<LineNumberTextarea\s+className="code-area"[^>]*showSummary=\{false\}/)
  assert.match(models, /value=\{fallbackText\}[\s\S]*?setFallbackEdits\(text\)/)
  assert.match(forms, /<LineNumberTextarea\s+className=\{`code-area compact/)
  assert.match(promptEditor, /wrapperClassName="system-prompt-line-number-field"/)
  assert.match(promptEditor, /aria-label=\{t\("identity\.desired_system_prompt_template"\)\}/)
  assert.match(people, /"people\.notes_one_per_line"\)\}\s*>\s*<LineNumberTextarea/)
  assert.match(content, /wrapperClassName="source-line-number-field"/)
  assert.match(content, /"content\.count_blank_lines"/)
  assert.match(channelAccess, /<LineNumberTextarea\s+aria-label=\{t\("settings\.add_rules_in_bulk"\)\}/)
})

test('admin resets do not clobber the shared line editor focus ring or line metrics', () => {
  assert.match(
    editorCss,
    /\.editor > textarea:focus,\s*\.editor > textarea:focus-visible \{[^}]*outline: 0;/,
  )
  assert.match(
    editorCss,
    /\.editor:has\(textarea:is\(:global\(\.invalid\), \[aria-invalid='true'\]\)\)/,
  )
  assert.match(
    foundationCss,
    /\.admin-shell textarea:not\(:where\(\.line-number-editor > textarea\)\)/,
  )
  assert.match(
    foundationCss,
    /\.admin-shell :where\(button, a, input, textarea\):not\(:where\(\[data-cw-select-trigger\], \.line-number-editor > textarea\)\):focus-visible/,
  )
  assert.match(
    formControlsCss,
    /\.field textarea:not\(:where\(\[data-cw-field\], \.source-editor, \.code-area, \.line-number-editor > textarea\)\)/,
  )
  assert.match(modelsCss, /\.hub-model-fallback-panel \.code-area \{[^}]*resize: none;/)
})
