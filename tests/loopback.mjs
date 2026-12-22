// Keep local runs on loopback even for service workers and browser background traffic.
// Playwright routes can still supply in-memory responses for the explicit mirror tests.
export const loopbackArgs = [
  '--proxy-server=http://127.0.0.1:1',
  '--proxy-bypass-list=127.0.0.1;localhost',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
  '--disable-background-networking',
  '--disable-quic',
]

export async function guardLoopback(context, host) {
  const origin = new URL(host).origin
  if (new URL(host).hostname !== '127.0.0.1') throw Error('Expected an IPv4 loopback origin')
  await context.route(/^https?:/, (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue()
    console.error(
      'Blocked unexpected outbound request',
      route.request().method(),
      new URL(route.request().url()).origin,
    )
    return route.abort('blockedbyclient')
  })
}
