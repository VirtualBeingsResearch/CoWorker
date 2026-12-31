export {
  FULLSTACK_EXAMPLE_PLUGIN_ID,
  STRICT_STANDALONE_CSP,
  createFullstackExamplePlugin,
  type FullstackExampleConfig,
  type FullstackExamplePluginOptions,
} from './plugin.js'

import { createFullstackExamplePlugin } from './plugin.js'

const plugin = createFullstackExamplePlugin()

export default plugin
