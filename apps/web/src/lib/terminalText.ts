// A terminal escape sequence: a control sequence such as a color or a cursor
// move (ESC [ ... final byte), or an operating system command up to its
// terminator, such as a window title or a link (ESC ] ... BEL or ESC \), or
// any other escape of one character (ESC 7, ESC =, ...).
const ESCAPE_SEQUENCE =
  // eslint-disable-next-line no-control-regex -- matching terminal control sequences is the point
  /\u001B(?:\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[\x30-\x7E])/g

// Control characters other than tab, newline and carriage return.
// eslint-disable-next-line no-control-regex -- matching unprintable terminal characters is the point
const UNPRINTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/**
 * What a terminal shows for text that may carry escape sequences, such as the
 * output of a shell command. The output keeps them, and the model receives it
 * as it is; they are removed only when it is displayed.
 */
export function terminalText(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, '').replace(UNPRINTABLE, '')
}
