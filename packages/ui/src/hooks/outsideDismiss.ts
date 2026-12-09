type OutsideDismiss = {
  /** Nodes a pointer press or focus may stay within without dismissing. */
  surfaces(): (Node | null | undefined)[]
  onDismiss(): void
}

/** Listen for pointer presses and focus moves outside the given surfaces.
    Portal content stays reachable because the check walks the event's
    composed path. Mirrors observeComposition: plain DOM listening that a
    stub document can drive in tests. Returns a disposable. */
export function observeOutsideDismiss(document: Document, options: OutsideDismiss) {
  const outside = (event: Event) => {
    const path = event.composedPath()
    if (options.surfaces().some((surface) => surface && path.includes(surface))) return
    options.onDismiss()
  }
  document.addEventListener('pointerdown', outside)
  document.addEventListener('focusin', outside)
  return {
    dispose() {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    },
  }
}
