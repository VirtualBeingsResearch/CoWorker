/**
 * Local ambient declaration for DSH's built-in baseline `react-dom` module.
 *
 * `react-dom` is resolved by the DSH module loader at runtime (see the
 * baseline-module list in `scripts/build.mjs`) and is not installed into this
 * workspace. Declare only the surface this plugin uses so `tsc --noEmit`
 * type-checks the portal call.
 */
declare module 'react-dom' {
  import type * as React from 'react'

  export function createPortal(
    children: React.ReactNode,
    container: Element | DocumentFragment,
    key?: string | null,
  ): React.ReactPortal
}
