/**
 * The four modules, mounted together.
 *
 * A host opens a kernel and calls `mountModules`. It gets the modules, each
 * with its own services, and the kernel's registry knows them: an object of
 * any module is then read, shown on a card and decided about the same way on
 * every host.
 *
 * They are mounted together because they lean on each other. The body of a
 * work item is a document, and what is said about an object — its name, what
 * an account may do with it — is asked of the module that owns it.
 */
import { DocModule } from '../collab/module.js'
import type { DocServiceOptions } from '../collab/service.js'
import { DriveModule, type DriveModuleOptions } from '../drive/module.js'
import { ImModule, type ImModuleOptions } from '../im/module.js'
import type { Kernel } from '../kernel/index.js'
import { WorkModule, type WorkModuleOptions } from '../work/module.js'

export interface MountOptions {
  docs?: DocServiceOptions
  drive?: DriveModuleOptions
  im?: ImModuleOptions
  work?: WorkModuleOptions
}

export interface MountedModules {
  doc: DocModule
  work: WorkModule
  drive: DriveModule
  im: ImModule
  /** Stops what the modules listen for. What was written stays as it is. */
  close(): Promise<void>
}

/** Mounts the four modules on a kernel, and makes the actions of proposals carryable out. */
export function mountModules(kernel: Kernel, options: MountOptions = {}): MountedModules {
  const doc = new DocModule(kernel, options.docs)
  // The body of a work item is a document of the `doc` module's, kept by the same service.
  const work = new WorkModule(kernel, doc.docs, options.work)
  const drive = new DriveModule(kernel, options.drive)
  const im = new ImModule(kernel, options.im)
  for (const module of [im, doc, work, drive]) kernel.modules.register(module)
  kernel.actions.register(doc.acceptSuggestion)
  kernel.actions.register(work.transition)
  return {
    doc,
    work,
    drive,
    im,
    close: async () => {
      work.close()
      await doc.docs.close()
    },
  }
}
