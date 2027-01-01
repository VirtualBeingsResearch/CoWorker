export type EffectBadgeKind = 'hot' | 'restart'

/**
 * Per-field apply-mode badges are useful only when a card mixes immediate and
 * restart-required fields. Uniform cards rely on the card-level badge alone.
 */
export function effectBadgesForKeys(
  keys: readonly string[],
  isHot: (key: string) => boolean,
): (key: string) => EffectBadgeKind | undefined {
  const hotCount = keys.filter(isHot).length
  const mixed = keys.length > 0 && hotCount > 0 && hotCount < keys.length
  if (!mixed) return () => undefined
  return (key) => (isHot(key) ? 'hot' : 'restart')
}
