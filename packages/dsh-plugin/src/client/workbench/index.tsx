import {
  WorkbenchPanel as SharedWorkbenchPanel,
  type WorkbenchPanelProps,
} from '@coworker/ui/node-admin'
import { createStatusReader } from './statusReader.js'

export { createWorkbenchApi } from './api.js'

type Translate = (key: string, params?: Record<string, string | number>) => string

export function WorkbenchPanel(
  props: Omit<WorkbenchPanelProps, 'createReader'> & { t: Translate },
) {
  return <SharedWorkbenchPanel {...props} createReader={createStatusReader} />
}
