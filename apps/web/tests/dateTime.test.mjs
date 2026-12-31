import assert from 'node:assert/strict'
import test from 'node:test'

import {
  formatDate,
  formatTime,
  localDateKey,
  localDateTimeInputToIso,
  normalizeServerTimezone,
  parseTimestamp,
  pastedLogTimeToInput,
  toAbsoluteIso,
  toLocalDateTimeInput,
} from '../src/lib/dateTime.ts'

const originalTimezone = process.env.TZ

test.after(() => {
  if (originalTimezone === undefined) delete process.env.TZ
  else process.env.TZ = originalTimezone
})

test('uses the caller locale for date formatting without global mutable state', () => {
  const value = '2026-08-13T00:30:45.123Z'
  const options = { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }
  const expected = (locale) => new Date(value).toLocaleDateString(locale, options)

  assert.equal(formatDate(value, 'zh-CN', options), expected('zh-CN'))
  assert.equal(formatDate(value, 'en-US', options), expected('en-US'))
})

test('converts absolute timestamps to the browser current time zone', () => {
  process.env.TZ = 'Asia/Shanghai'

  assert.equal(toLocalDateTimeInput('2026-08-13T00:30:45.123Z'), '2026-08-13T08:30:45.123')
  assert.equal(
    formatTime('2026-08-13T00:30:45.123Z', 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
    '08:30',
  )
  assert.equal(localDateKey('2026-08-13T18:30:00Z'), '2026-08-14')

  process.env.TZ = 'America/Los_Angeles'
  assert.equal(toLocalDateTimeInput('2026-08-13T00:30:45.123Z'), '2026-08-12T17:30:45.123')
  assert.equal(
    formatTime('2026-08-13T00:30:45.123Z', 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
    '17:30',
  )
  assert.equal(localDateKey('2026-08-13T18:30:00Z'), '2026-08-13')
})

test('interprets naive API timestamps in the supplied server timezone', () => {
  process.env.TZ = 'America/Los_Angeles'
  assert.equal(normalizeServerTimezone('Asia/Shanghai'), 'Asia/Shanghai')

  assert.equal(
    toLocalDateTimeInput('2026-08-13T08:30:45.123', 'millisecond', 'Asia/Shanghai'),
    '2026-08-12T17:30:45.123',
  )
  assert.equal(
    toAbsoluteIso('2026-08-13T08:30:45.123', 'Asia/Shanghai'),
    '2026-08-13T00:30:45.123Z',
  )
})

test('uses the server timezone rules for the timestamp date', () => {
  assert.equal(normalizeServerTimezone('America/New_York'), 'America/New_York')

  assert.equal(toAbsoluteIso('2026-01-15T12:00:00', 'America/New_York'), '2026-01-15T17:00:00.000Z')
  assert.equal(toAbsoluteIso('2026-07-15T12:00:00', 'America/New_York'), '2026-07-15T16:00:00.000Z')
  assert.equal(toAbsoluteIso('2026-11-01T01:30:00', 'America/New_York'), '2026-11-01T05:30:00.000Z')
  assert.equal(toAbsoluteIso('2026-03-08T02:30:00', 'America/New_York'), '')
})

test('supports a fixed server offset when an IANA timezone is unavailable', () => {
  assert.equal(normalizeServerTimezone('+05:30'), '+05:30')
  assert.equal(toAbsoluteIso('2026-08-13T08:30:00', '+05:30'), '2026-08-13T03:00:00.000Z')
})

test('turns datetime-local values into absolute instants', () => {
  process.env.TZ = 'Asia/Shanghai'

  assert.equal(localDateTimeInputToIso('2026-08-13T08:30'), '2026-08-13T00:30:00.000Z')
  assert.equal(
    toAbsoluteIso('2026-08-13T08:30:00+08:00', 'America/New_York'),
    '2026-08-13T00:30:00.000Z',
  )
})

test('normalizes copied log timestamps for history filters', () => {
  process.env.TZ = 'Asia/Shanghai'

  assert.equal(
    pastedLogTimeToInput('2026-08-18T14:32:10.123456', 'start', 'Asia/Shanghai'),
    '2026-08-18T14:32:10.123',
  )
  assert.equal(
    pastedLogTimeToInput('2026/08/18 14:32:10', 'start', 'Asia/Shanghai'),
    '2026-08-18T14:32:10.000',
  )
  assert.equal(
    pastedLogTimeToInput('2026/8/18 14:32:10', 'start', 'Asia/Shanghai'),
    '2026-08-18T14:32:10.000',
  )
  assert.equal(
    pastedLogTimeToInput('2026年8月18日 14:32:10', 'start', 'Asia/Shanghai'),
    '2026-08-18T14:32:10.000',
  )
  assert.equal(
    pastedLogTimeToInput('2026-08-18', 'start', 'Asia/Shanghai'),
    '2026-08-18T00:00:00.000',
  )
  assert.equal(
    pastedLogTimeToInput('2026-08-18', 'end', 'Asia/Shanghai'),
    '2026-08-18T23:59:59.999',
  )
  assert.equal(pastedLogTimeToInput('not-a-log-time', 'start', 'Asia/Shanghai'), '')
})

test('rejects empty and invalid timestamp values', () => {
  assert.equal(normalizeServerTimezone('Mars/Olympus'), '')
  assert.equal(parseTimestamp('not-a-timestamp'), null)
  assert.equal(parseTimestamp('2026-08-13T08:30:00', 'Mars/Olympus'), null)
  assert.equal(toAbsoluteIso(''), '')
  assert.equal(toLocalDateTimeInput(undefined), '')
})
