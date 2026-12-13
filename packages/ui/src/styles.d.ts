/** The class names one stylesheet exports: read them, never render them. */
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}

/**
 * A stylesheet imported for its side effect, such as the one bundled page sheet.
 * Declared after the class-map form on purpose: a `*.css` pattern also matches
 * `*.module.css` specifiers, and a program that compiles this package and its
 * consumers resolves a specifier with the first pattern it registered. This file
 * owns both patterns so that order is written down here, not left to whichever
 * compilation unit happens to declare its own wildcard first.
 */
declare module '*.css' {
  const text: string
  export default text
}
