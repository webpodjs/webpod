import { value } from './value.mjs'

export const name = 'demo'

export function apply() {
  process.emit('demo-value', value)
}
