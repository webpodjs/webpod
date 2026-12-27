// node-addon-require-builtin and node-addon-internal-loader's API: node's internal modules by id.
const builtin = require('node-addon-require-builtin')
const { getOrInitializeCascadedLoader } = builtin.requireBuiltin('internal/modules/esm/loader')
const loader = getOrInitializeCascadedLoader()
console.log('esm loader', typeof loader.import, typeof loader.resolve, typeof loader.loadCache.get)
console.log('cjs loader', builtin.requireBuiltin('internal/modules/cjs/loader').Module === require('node:module'))
const realm = builtin.requireBuiltin('internal/bootstrap/realm')
console.log('realm', typeof realm.internalBinding, typeof realm.BuiltinModule)
console.log('package_json_reader', typeof builtin.requireBuiltin('internal/modules/package_json_reader').read)
console.log('allowed', builtin.isAllowedInternalId('internal/url'), builtin.isAllowedInternalId(1))
for (const id of ['internal/no-such-module', 42]) {
  try { builtin.requireBuiltin(id) } catch (e) { console.log('refused', JSON.stringify(id), e.constructor.name, e.code ?? '', e.message) }
}
const { mode, product, backend, abi } = builtin.getBindingInfo()
console.log('binding', mode, product, backend, abi)
