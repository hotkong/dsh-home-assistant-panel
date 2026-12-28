#!/usr/bin/env node
/**
 * DSH 0.3 compatibility checks that do not need a browser:
 *  - the manifest covers the DSH release lines the plugin supports;
 *  - both same-origin routes are authenticated and owner-only;
 *  - prompt injection understands the current Session/workingDirectory shape.
 *
 *   node test/compat.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { apply, Config } from '../lib/index.js'
import { renderBlock, sessionWorkspace } from '../lib/prompt.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
if (pkg.engines?.dsh !== '>=0.3.0-rc.2 <0.5.0-0') {
  console.error('FAIL: engines.dsh must cover the DSH 0.3 and 0.4 release lines, got', pkg.engines?.dsh)
  process.exit(1)
}
if (pkg.peerDependencies?.['@deepseek-ai/cordis'] !== '~4.3.0' || pkg.peerDependencies?.['@deepseek-ai/schemastery'] !== '~3.21.0') {
  console.error('FAIL: peer dependency ranges do not match the DSH 0.4 runtime')
  process.exit(1)
}

const routes = new Map()
const scoped = {
  systemPrompt: { section: () => () => {} },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    },
  },
  effect(fn) {
    return fn()
  },
  logger: console,
}
const ctx = {
  logger: console,
  tools: { register: () => () => {} },
  get(name) {
    if (name === 'credentials') {
      return {
        describe: async () => ({ configured: false, writable: true }),
        set: async () => {},
        unset: async () => {},
      }
    }
    if (name === 'workingDirectory') return { get: () => '/workspaces/homeassistant' }
    return undefined
  },
  inject(_names, callback) {
    callback(scoped)
  },
  effect(fn) {
    return fn()
  },
}

apply(
  ctx,
  new Config({
    baseUrl: '',
    inject: { enabled: true, workspaces: ['/workspaces/homeassistant'] },
  }),
)

function response() {
  const result = { status: 0, headers: {}, body: '' }
  return {
    result,
    writeHead(status, headers = {}) {
      result.status = status
      result.headers = headers
    },
    end(chunk = '') {
      result.body += String(chunk)
    },
  }
}

for (const path of ['/dsh-home-assistant/status', '/dsh-home-assistant/token']) {
  const route = routes.get(path)
  if (!route) {
    console.error(`FAIL: ${path} was not registered`)
    process.exit(1)
  }
  if (route.auth !== 'required') {
    console.error(`FAIL: ${path} must require DSH authentication, got`, route.auth)
    process.exit(1)
  }
  const denied = response()
  await route.handler({ method: 'GET', url: path }, denied, undefined)
  if (denied.result.status !== 403) {
    console.error(`FAIL: ${path} accepted a request without an owner Peer`, denied.result)
    process.exit(1)
  }
}

const owner = { principal: { kind: 'owner' } }
const statusResponse = response()
await routes.get('/dsh-home-assistant/status').handler(
  { method: 'GET', url: '/dsh-home-assistant/status' },
  statusResponse,
  owner,
)
if (statusResponse.result.status !== 200 || !statusResponse.result.body.includes('"ok":false')) {
  console.error('FAIL: status route did not return the unconfigured snapshot', statusResponse.result)
  process.exit(1)
}

const tokenResponse = response()
await routes.get('/dsh-home-assistant/token').handler(
  { method: 'GET', url: '/dsh-home-assistant/token' },
  tokenResponse,
  owner,
)
if (tokenResponse.result.status !== 200 || !tokenResponse.result.body.includes('"ref":"HA_TOKEN"')) {
  console.error('FAIL: token route metadata request failed', tokenResponse.result)
  process.exit(1)
}

const snapshot = {
  ok: true,
  at: Date.now(),
  label: 'HA',
  url: 'http://homeassistant.local:8123',
  version: { core: '2026.12.0' },
  core_state: 'RUNNING',
  scale: {},
  stats: [],
  hints: [],
}
const config = { inject: { enabled: true, workspaces: ['/srv/current'] } }
if (!renderBlock(snapshot, config, { session: { header: { cwd: '/srv/current' } } }).startsWith('<home_assistant')) {
  console.error('FAIL: current Session context was not accepted by the workspace allowlist')
  process.exit(1)
}
if (sessionWorkspace({ session: { header: { cwd: '/srv/header' } } }, { get: () => '/srv/live' }) !== '/srv/live') {
  console.error('FAIL: live workingDirectory did not override the Session header cwd')
  process.exit(1)
}

const statusAfter = response()
await routes.get('/dsh-home-assistant/status').handler(
  { method: 'POST', url: '/dsh-home-assistant/status' },
  statusAfter,
  owner,
)
if (statusAfter.result.status !== 405) {
  console.error('FAIL: status route accepted a non-GET method', statusAfter.result)
  process.exit(1)
}

console.log('compat harness: PASS')
