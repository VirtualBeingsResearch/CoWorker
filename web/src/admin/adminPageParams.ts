

export function safeLocationParam(key: string, pattern: RegExp): string {
  const value = new URLSearchParams(window.location.search).get(key) || '';
  return pattern.test(value) ? value : '';
}

export function boundedLocationParam(key: string, maxLength: number): string {
  const value = new URLSearchParams(window.location.search).get(key) || '';
  return value.length <= maxLength ? value : '';
}
