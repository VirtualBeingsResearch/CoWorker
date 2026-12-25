import { useCallback, useMemo, useState } from 'react'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function aliasStore(nodeId: string, storage: StorageLike | undefined) {
  const key = `coworker-im:room-aliases:${nodeId}`
  return {
    read(): Record<string, string> {
      try {
        const pairs: unknown = JSON.parse(storage?.getItem(key) ?? '{}')
        return pairs && typeof pairs === 'object' && !Array.isArray(pairs)
          ? Object.fromEntries(
              Object.entries(pairs).filter(([, value]) => typeof value === 'string'),
            )
          : {}
      } catch {
        return {}
      }
    },
    write(value: Record<string, string>) {
      try {
        storage?.setItem(key, JSON.stringify(value))
      } catch {
        /* The alias still works for this open panel. */
      }
    },
  }
}

export function useRoomAliases(nodeId: string, storage: StorageLike | undefined) {
  const catalog = useMemo(() => aliasStore(nodeId, storage), [nodeId, storage])
  const [aliases, setAliases] = useState(() => catalog.read())
  const setAlias = useCallback(
    (key: string, value: string) => {
      setAliases((current) => {
        const next = { ...current }
        if (value) next[key] = value
        else delete next[key]
        catalog.write(next)
        return next
      })
    },
    [catalog],
  )
  return { aliases, setAlias }
}
