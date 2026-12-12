/**
 * What a host that has no provider mounts: a desktop application's, on its
 * own machine. It is the platform with its two channels, the guard of a
 * loopback address, and the pieces a host ties its `im-proto` node to it with.
 *
 * The sign-in pages and the provider are not here, so that a bundle which
 * carries this — a plugin's — does not carry them.
 */
export * from './actors.js'
export * from './capabilities.js'
export * from './chat.js'
export * from './guard.js'
export * from './host.js'
export * from './migration/index.js'
export * from './platform.js'
export * from './spaces.js'
