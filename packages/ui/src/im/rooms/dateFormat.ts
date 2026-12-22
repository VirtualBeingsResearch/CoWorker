import { useMemo } from 'react'
import type { FormatDate } from './types.js'

export function useRoomDateFormat(locale: string) {
  return useMemo<FormatDate>(() => {
    let formatter: Intl.DateTimeFormat
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
    try {
      formatter = new Intl.DateTimeFormat(locale, options)
    } catch {
      formatter = new Intl.DateTimeFormat(undefined, options)
    }
    return (value) => {
      const date = new Date(value)
      return Number.isFinite(date.getTime()) ? formatter.format(date) : ''
    }
  }, [locale])
}
