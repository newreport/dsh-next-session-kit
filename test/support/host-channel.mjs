// Shared harness for the host half's routes.
//
// The host registers exact Fetch routes on DSH's shared `/api` channel
// (`connection.fetch.register`), which is what the shipped
// `dsh-session-log-export` plugin does. These tests still drive each route with
// a node-shaped `(req, res)` pair, so this module supplies the two adapters:
// one that captures registrations, and one that presents a node request to the
// registered Fetch handler and writes the Fetch response back to a node shape.
import assert from 'node:assert/strict'

/** Build a Fetch request from one node-shaped fake request. */
async function toFetchRequest(req) {
  const url = req.url ?? '/'
  const absolute = /^[a-z]+:\/\//iu.test(url) ? url : `http://127.0.0.1${url.startsWith('/') ? '' : '/'}${url}`
  const headers = {}
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    if (value !== undefined) headers[key] = String(value)
  }
  let body
  if (req.method !== 'GET' && req.method !== 'HEAD' && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    if (chunks.length > 0) body = Buffer.concat(chunks)
  }
  return new Request(absolute, { method: req.method ?? 'GET', headers, ...body === undefined ? {} : { body } })
}

/** Write one Fetch response into a node-shaped fake response. */
async function writeToNode(res, response) {
  const headers = {}
  for (const [key, value] of response.headers.entries()) headers[key] = value
  res.writeHead(response.status, headers)
  res.end(await response.text())
}

/**
 * Activate the host plugin against a fake context and capture its routes.
 * @param {object} ctx - fake Cordis context (must carry `connection`, `get`, `emit`, `logger`, `inject`, `effect`).
 * @param {Function} apply - the host plugin's `apply`.
 * @returns {{ routes: object[], byPath: (path: string) => object }}
 */
export function captureRoutes(ctx, apply) {
  const routes = []
  ctx.connection = {
    fetch: {
      register(route) {
        routes.push(Object.assign(route, {
          // Node-shaped driver so a call site can stay `route.handler(req, res)`.
          handler(req, res) {
            return toFetchRequest(req).then(request => route.fetch(request)).then(response => writeToNode(res, response))
          },
        }))
        return () => Promise.resolve()
      },
    },
  }
  apply(ctx)
  const byPath = (path) => {
    const found = routes.find(candidate => candidate.path === path)
    assert.ok(found !== undefined, `apply must register the route ${path}`)
    return found
  }
  return { routes, byPath }
}
