/**
 * Runtime-local clock helpers shared by the built-in tools and the attention
 * control channel. Both formats are local time (never UTC): everything the
 * model compares against a message comes from the same wall clock the runtime
 * reports.
 */

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** `YYYY-MM-DD HH:mm:ss` in the runtime's local time. */
export function nowFormatted(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** `MM-DD HH:mm` in the runtime's local time; the raw value when it is not a timestamp. */
export function shortLocalTime(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}
