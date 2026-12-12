/**
 * The projection notes that go above what a module answers, once per context.
 *
 * What a document or a work item looks like — its block anchors, its
 * suggestions — is said by the CoWorker itself, in its own language, the
 * first time a context reads a module. It is not said by the server: a
 * projection is data, and stays cacheable as it is.
 *
 * A context is the main line, one sprite or one bubble: each reads on its
 * own, so one having read a document does not leave another without the
 * notes. When a context's short-term memory is compressed or cleared, what
 * it had read is gone from it; its host says so with `forget`, and the notes
 * are said again on its next read.
 */
import { tr } from '@coworker/i18n'

export class ProjectionIntros {
  private readonly said = new Map<string, Set<string>>()

  /** The notes for `module`, when this context has not had them yet; `undefined` the second time. */
  take(contextId: string, module: string): string | undefined {
    let modules = this.said.get(contextId)
    if (!modules) {
      modules = new Set()
      this.said.set(contextId, modules)
    }
    if (modules.has(module)) return undefined
    modules.add(module)
    return notesFor(module)
  }

  /** Forgets what a context read — every context when none is named. */
  forget(contextId?: string): void {
    if (contextId === undefined) this.said.clear()
    else this.said.delete(contextId)
  }
}

/** The notes of a module, in the CoWorker's language. None for what is not a module. */
export function notesFor(module: unknown): string | undefined {
  switch (module) {
    case 'doc':
      return tr('platform.projection_intro.doc')
    case 'work':
      return tr('platform.projection_intro.work')
    case 'im':
      return tr('platform.projection_intro.im')
    case 'drive':
      return tr('platform.projection_intro.drive')
    default:
      return undefined
  }
}
