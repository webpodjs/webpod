// cordis's loader with its HMR plugin watching src/: src/plugin.mjs reports the value src/value.mjs exports each time it
// starts; value.mjs is changed twice, and each change reloads the plugin with the new value. The plugin reads node's
// module cache through node-addon-require-builtin.
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { writeFileSync } from 'node:fs'

const file = new URL('./src/value.mjs', import.meta.url)
writeFileSync(file, 'export const value = 1\n')

const seen = []
let waiting = null
process.on('demo-value', (v) => {
  seen.push(v)
  if (waiting?.want === v) waiting.resolve()
})
const reported = (want) => new Promise((resolve, reject) => {
  if (seen.includes(want)) return resolve()
  const timer = setTimeout(() => reject(new Error('no reload to ' + want + ' (seen ' + seen.join(',') + ')')), 20000)
  waiting = { want, resolve: () => { clearTimeout(timer); resolve() } }
})

const root = new Context()
await root.plugin(Loader, { baseUrl: import.meta.url })
console.log('internal loader', root.loader.internal?.version !== undefined)
await root.loader.create({ name: '@deepseek-ai/cordis-plugin-timer' })
await root.loader.create({ name: '@deepseek-ai/cordis-plugin-hmr', config: { root: ['src'], debounce: 50 } })
await root.loader.create({ name: './src/plugin.mjs' })
await reported(1)
console.log('cached', root.loader.internal.loadCache.has(new URL('./src/plugin.mjs', import.meta.url).href), root.loader.internal.loadCache.has(file.href))
// (the watcher's first events)
await new Promise((resolve) => setTimeout(resolve, 300))
for (const value of [2, 3]) {
  writeFileSync(file, 'export const value = ' + value + '\n')
  await reported(value)
}
console.log('values', seen.join(','))
writeFileSync(file, 'export const value = 1\n')
process.exit(0)
