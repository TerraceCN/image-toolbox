const worker = new Worker(new URL('./probe.ts', import.meta.url), { type: 'module' })
worker.onmessage = (e) => {
  if (typeof e.data === 'string') console.log(e.data)
  else document.body.textContent = JSON.stringify(e.data)
}
worker.onerror = (e) => (document.body.textContent = JSON.stringify({ error: e.message }))
worker.postMessage(true)
