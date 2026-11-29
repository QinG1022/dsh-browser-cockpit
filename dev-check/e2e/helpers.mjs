import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'

export const results = []

export async function check(name, fn) {
  try {
    await fn()
    results.push(`ok ${name}`)
    console.log(`ok ${name}`)
  } catch (error) {
    const detail = String(error.stack ?? error.message ?? error).split('\n').slice(0, 4).join('%0A')
    results.push(`FAIL ${name}: ${error.stack ?? error.message}`)
    console.error(`FAIL ${name}: ${error.stack ?? error.message}`)
    console.error(`::error title=E2E ${name.replaceAll(':', ' ')}::${detail.slice(0, 1000)}`)
    throw error
  }
}

export async function startServer(routes) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes[url.pathname]
    if (route === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    try {
      await route(req, res, url)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(error.message)
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    server,
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

export async function makeTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

export async function cleanupTempDir(directory) {
  if (typeof directory === 'string' && directory !== '') {
    await rm(directory, { recursive: true, force: true })
  }
}
