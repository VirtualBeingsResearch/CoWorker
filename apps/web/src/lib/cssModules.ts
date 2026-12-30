/**
 * Maps whitespace-separated class tokens through a CSS Module dictionary,
 * preserving unknown external tokens (e.g. classes passed from another module).
 */
export function createClassMapper(styles: Readonly<Record<string, string>>) {
  return (...parts: ReadonlyArray<string | false | null | undefined>): string => {
    const out: string[] = []
    for (const part of parts) {
      if (!part) continue
      for (const token of part.split(/\s+/)) {
        if (!token) continue
        out.push(Object.prototype.hasOwnProperty.call(styles, token) ? styles[token]! : token)
      }
    }
    return out.join(' ')
  }
}
