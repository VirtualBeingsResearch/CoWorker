import demoStyles from './demo.module.css'
import { createClassMapper } from '../lib/cssModules'

export { demoStyles }
export const dc = createClassMapper(demoStyles)
