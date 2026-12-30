/**
 * Public contracts for CoWorker message channel plugins: descriptors, the
 * adapter/runtime-context surface, the opaque progress-handle protocol, and
 * the `channels:registry` service token. Pure protocol only — zero runtime,
 * implementation, or `cordis` dependencies.
 */
export type {
  CommunicateDispatchRequest,
  ConnectionSummary,
  IncomingAttachment,
} from '@coworker/contracts'
export * from './descriptor.js'
export * from './adapter.js'
export * from './progress.js'
export * from './context.js'
export * from './service.js'
export * from './helpers.js'
export * from './paths.js'
