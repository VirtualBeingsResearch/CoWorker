import assert from 'node:assert/strict'
import test from 'node:test'

import { terminalText } from '../src/lib/terminalText.ts'

test('shows what a terminal shows for command output', () => {
  // PowerShell 7 colors its errors and highlights what Select-String finds.
  assert.equal(terminalText('\u001B[31;1mGet-Item: \u001B[0mmissing'), 'Get-Item: missing')
  assert.equal(terminalText('h\u001B[7mell\u001B[0mo'), 'hello')
  assert.equal(terminalText('\u001B]0;window title\u0007plain'), 'plain')
})

test('keeps text, line breaks and tabs as they are', () => {
  assert.equal(
    terminalText('\u7B2C\u4E00\u884C\r\n\t\u7B2C\u4E8C\u884C \u001B[31m\u7EA2\u8272\u001B[0m'),
    '\u7B2C\u4E00\u884C\r\n\t\u7B2C\u4E8C\u884C \u7EA2\u8272',
  )
  assert.equal(terminalText('no escapes here'), 'no escapes here')
})
