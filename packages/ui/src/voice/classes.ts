import css from './styles.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

/** Resolve the voice surface's class names through its own CSS Module. */
export function voiceClass(...parts: ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === 'string') {
      for (const token of part.split(/\s+/)) {
        if (!token) continue
        const hashed = css[token]
        out.push(hashed ? `${hashed} ${token}` : token)
      }
      return
    }
    for (const item of part) add(item)
  }
  for (const part of parts) add(part)
  return out.join(' ')
}
