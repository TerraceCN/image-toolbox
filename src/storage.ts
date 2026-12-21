import * as db from 'idb-keyval'

// Preserve local Caddy data. Sibling project sites share the same browser origin.
const base = import.meta.env?.BASE_URL ?? '/'
export const localRoot = base === '/' && import.meta.env?.MODE !== 'pages'
const store = localRoot ? undefined : db.createStore('yingzhan:' + base, 'keyval')
export const foldedKey = localRoot ? 'folded' : 'yingzhan:' + base + 'folded'
export const get = <T = any>(key: string) => db.get<T>(key, store)
export const set = (key: string, value: unknown) => db.set(key, value, store)
export const del = (key: string) => db.del(key, store)
export const keys = <K extends IDBValidKey>() => db.keys<K>(store)
export const setMany = (pairs: [string, unknown][]) => db.setMany(pairs, store)
