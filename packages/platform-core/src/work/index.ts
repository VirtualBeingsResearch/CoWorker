/**
 * The `work` module: projects and the work items in them.
 *
 * An item is fields and a body, and the body is a document of the `doc`
 * module's own — built with `DocModule`, which is why the two modules are
 * mounted together. Here is where an item stands on a board (`rank`), what an
 * item may be asked for (`WorkItems`, `WorkProjects`), what other systems
 * report of it (`WebhookService`), and the module itself.
 */
export * from './items.js'
export * from './module.js'
export * from './projects.js'
export * from './rank.js'
export * from './shared.js'
export * from './webhook.js'
