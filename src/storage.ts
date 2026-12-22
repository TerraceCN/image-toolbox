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

// A synchronous put error (e.g. a failed structured clone) must also roll back
// earlier puts in this transaction. Keep existing files until commit completes.
const modelStore = store ?? db.createStore('keyval-store', 'keyval')
export const writeModels = (files: [string, Blob][], signal: AbortSignal) =>
  modelStore('readwrite', async (objectStore) => {
    const tx = objectStore.transaction
    const abort = () => {
      try {
        tx.abort()
      } catch {}
    }
    const done = db.promisifyRequest(tx)
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      for (const [name, blob] of files) objectStore.put(blob, 'model:' + name)
      await done
    } catch (e) {
      abort()
      await done.catch(() => {})
      throw e
    } finally {
      signal.removeEventListener('abort', abort)
    }
  })
