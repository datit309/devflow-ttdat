import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { TeamEngine } from '../team/engine.js'

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers = {}) {
      this.statusCode = code
      for (const [k, v] of Object.entries(headers)) {
        this.headers[k.toLowerCase()] = v
      }
    },
    end(chunk = '') {
      this.body += chunk
    }
  }
}

test('DSH index.js routes block untrusted Origin, path traversal sessionId, and untrusted cwd', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-dsh-sec-'))
  const wsDir = path.join(tmpDir, 'workspace')
  const outsideDir = path.join(tmpDir, 'workspace-evil')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  // Place a secret JSON file outside workspace
  const secretPath = path.join(outsideDir, 'secret.json')
  fs.writeFileSync(secretPath, JSON.stringify({ secret: 'TOP_SECRET_LEAK' }))
  const outsideTeamDir = path.join(outsideDir, '.supergraph', 'team')
  fs.mkdirSync(outsideTeamDir, { recursive: true })
  fs.writeFileSync(path.join(outsideTeamDir, 'state.json'), JSON.stringify({ mission: { objective: 'OUTSIDE_LEAK' }, tasks: [] }))

  // Valid workspace mission
  const engine = new TeamEngine(wsDir, 'valid-session')
  engine.initMission({ objective: 'Workspace Mission', baseBranch: 'main' })

  const routes = new Map()
  const mockCtx = {
    get(key) {
      if (key === 'workspaceRegistry') {
        return { list: () => [{ record: { path: wsDir } }] }
      }
      return undefined
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
      }
    }
  }
  apply(mockCtx)

  const stateHandler = routes.get('/api/supergraph/team/state')
  const uiHandler = routes.get('/api/supergraph/team/ui')
  assert.ok(stateHandler && uiHandler, 'DSH routes must be registered')

  // 1. Untrusted Origin rejected with 403 on both /state and /ui
  for (const badOrigin of ['https://evil.example', 'http://localhost.evil.com', 'null']) {
    const resState = createMockRes()
    stateHandler({ url: '/api/supergraph/team/state', headers: { origin: badOrigin } }, resState)
    assert.equal(resState.statusCode, 403, `/state must reject Origin: ${badOrigin}`)

    const resUi = createMockRes()
    uiHandler({ url: '/api/supergraph/team/ui', headers: { origin: badOrigin } }, resUi)
    assert.equal(resUi.statusCode, 403, `/ui must reject Origin: ${badOrigin}`)
  }

  // 1b. OPTIONS preflight returns 204 for allowed origin on both /state and /ui
  for (const handler of [stateHandler, uiHandler]) {
    const resOpt = createMockRes()
    handler({ method: 'OPTIONS', url: '/api/supergraph/team/state', headers: { origin: 'http://localhost:3080' } }, resOpt)
    assert.equal(resOpt.statusCode, 204)
    assert.equal(resOpt.headers['access-control-allow-origin'], 'http://localhost:3080')
  }

  // 2. Allowed loopback / IPv6 origins accepted and reflected (no wildcard '*')
  for (const goodOrigin of ['http://localhost:3080', 'http://127.0.0.1:3080', 'http://[::1]:3080']) {
    const res = createMockRes()
    stateHandler({ url: `/api/supergraph/team/state?cwd=${encodeURIComponent(wsDir)}&sessionId=valid-session`, headers: { origin: goodOrigin } }, res)
    assert.equal(res.statusCode, 200, `must allow ${goodOrigin}`)
    assert.equal(res.headers['access-control-allow-origin'], goodOrigin)
    assert.equal(JSON.parse(res.body).mission?.objective, 'Workspace Mission')
  }

  // 3. Path traversal sessionId rejected with 400 and never leaks secret.json
  const relTraversal = path.relative(path.join(wsDir, '.supergraph', 'team', 'sessions'), secretPath).replace(/\.json$/, '')
  const resTrav = createMockRes()
  stateHandler({
    url: `/api/supergraph/team/state?cwd=${encodeURIComponent(wsDir)}&sessionId=${encodeURIComponent(relTraversal)}`,
    headers: { origin: 'http://127.0.0.1:3080' }
  }, resTrav)
  assert.equal(resTrav.statusCode, 400, 'path traversal sessionId must return 400')
  assert.ok(!resTrav.body.includes('TOP_SECRET_LEAK'), 'must never leak outside JSON file')

  // 4. Sibling-prefix outside cwd must NOT be read
  const resOutside = createMockRes()
  stateHandler({
    url: `/api/supergraph/team/state?cwd=${encodeURIComponent(outsideDir)}`,
    headers: { origin: 'http://127.0.0.1:3080' }
  }, resOutside)
  assert.ok(!resOutside.body.includes('OUTSIDE_LEAK'), 'must reject sibling-prefix cwd outside workspace')
})

test('sg-team-ui server enforces origin whitelist, blocks traversal/arbitrary cwd, and init-demo creates 4 tasks', async (t) => {
  const mod = await import('../bin/sg-team-ui.js')
  assert.equal(typeof mod.createTeamUiServer, 'function', 'sg-team-ui.js must export createTeamUiServer')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ui-sec-'))
  const repoDir = path.join(tmpDir, 'repo')
  const outsideDir = path.join(tmpDir, 'repo-evil')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const server = mod.createTeamUiServer({ repoRoot: repoDir })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  // 1. Untrusted Origin on POST /api/init-demo & /api/reset -> 403
  for (const endpoint of ['/api/init-demo', '/api/reset']) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' }
    })
    assert.equal(res.status, 403, `${endpoint} must reject untrusted origin`)
  }

  // 2. OPTIONS preflight for allowed origin -> 204
  const optRes = await fetch(`${baseUrl}/api/init-demo`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:3080' }
  })
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers.get('access-control-allow-origin'), 'http://localhost:3080')

  // 3. Invalid sessionId returns 400
  const badSidRes = await fetch(`${baseUrl}/api/state?sessionId=..%2F..%2Fetc%2Fpasswd`)
  assert.equal(badSidRes.status, 400)

  // 4. POST /api/init-demo with outside cwd does NOT write outside allowed roots
  const outsideRes = await fetch(`${baseUrl}/api/init-demo?cwd=${encodeURIComponent(outsideDir)}`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:3080' }
  })
  assert.equal(outsideRes.status, 403, 'mutating request with disallowed cwd must return 403')
  assert.equal(fs.existsSync(path.join(outsideDir, '.supergraph')), false, 'must not write to disallowed cwd')

  // 4b. Symlink inside repoDir pointing outside + non-existent child subdir must return 403
  const escapeLink = path.join(repoDir, 'escape-link')
  fs.symlinkSync(outsideDir, escapeLink)
  const symlinkEscapeCwd = path.join(escapeLink, 'nonexistent-child')
  const escapeRes = await fetch(`${baseUrl}/api/init-demo?cwd=${encodeURIComponent(symlinkEscapeCwd)}`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:3080' }
  })
  assert.equal(escapeRes.status, 403, 'symlink-ancestor + nonexistent child escape must return 403')
  assert.equal(fs.existsSync(path.join(outsideDir, 'nonexistent-child')), false, 'must not create subdir via symlink escape')

  // 5. Valid POST /api/init-demo creates all 4 demo tasks
  const initRes = await fetch(`${baseUrl}/api/init-demo?sessionId=demo-1`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:3080' }
  })
  assert.equal(initRes.status, 200)
  const stateRes = await fetch(`${baseUrl}/api/state?sessionId=demo-1`, {
    headers: { Origin: 'http://127.0.0.1:3080' }
  })
  assert.equal(stateRes.status, 200)
  const state = await stateRes.json()
  assert.equal(state.tasks.length, 4, `Expected 4 demo tasks, got ${state.tasks.length}`)
  assert.deepEqual(
    state.tasks.map(x => x.id),
    ['task-1-schema', 'task-2-engine', 'task-3-worktree', 'task-4-mcp']
  )
})

test('sg-team-ui CLI entrypoint starts when invoked via symlinked bin path', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ui-symlink-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const realScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/sg-team-ui.js')
  const linkBin = path.join(tmpDir, 'sg-team-ui')
  fs.symlinkSync(realScript, linkBin)

  // Pick a random free high port
  const testPort = 43000 + Math.floor(Math.random() * 10000)
  const child = spawn(process.execPath, [linkBin], {
    cwd: tmpDir,
    env: { ...process.env, PORT: String(testPort) },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => {
    try { child.kill('SIGTERM') } catch {}
  })

  const started = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('sg-team-ui did not start via symlink')), 5000)
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk.toString()
      if (out.includes(`http://127.0.0.1:${testPort}`)) {
        clearTimeout(timer)
        resolve(true)
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`sg-team-ui exited prematurely with code ${code}; stdout=${out}`))
    })
  })

  assert.equal(started, true)
  const res = await fetch(`http://127.0.0.1:${testPort}/api/state`)
  assert.equal(res.status, 200)
})
