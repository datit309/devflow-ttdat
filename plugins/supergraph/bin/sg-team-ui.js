#!/usr/bin/env node

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { exec } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TeamEngine, sanitizeSessionId, isAllowedOrigin, isWithinAllowedRoots } from '../team/engine.js'
import { getTeamUiHtml } from '../team/ui-html.js'

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3333

function findStateRoot(startDir) {
  const candidates = [
    startDir,
    process.env.DSH_WORKSPACE,
    process.cwd()
  ].filter(Boolean)

  let newestDir = null
  let newestMtime = 0

  for (const c of candidates) {
    const file = path.join(c, '.supergraph', 'team', 'state.json')
    if (fs.existsSync(file)) {
      try {
        const stats = fs.statSync(file)
        if (stats.mtimeMs > newestMtime) {
          newestMtime = stats.mtimeMs
          newestDir = c
        }
      } catch {}
    }
  }

  if (newestDir) return newestDir

  let curr = path.resolve(startDir || process.cwd())
  while (curr && curr !== path.dirname(curr)) {
    if (fs.existsSync(path.join(curr, '.supergraph', 'team', 'state.json'))) {
      return curr
    }
    curr = path.dirname(curr)
  }
  return startDir || process.cwd()
}

export function createTeamUiServer({ repoRoot = process.cwd(), allowedRoots } = {}) {
  const envRoots = (process.env.SUPERGRAPH_ALLOWED_ROOTS || '')
    .split(path.delimiter)
    .map(s => s.trim())
    .filter(Boolean)
  const trustedRoots = Array.isArray(allowedRoots)
    ? allowedRoots.filter(Boolean)
    : [repoRoot, process.env.DSH_WORKSPACE, process.cwd(), ...envRoots].filter(Boolean)

  const corsHeaders = (origin) => (origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {})

  return http.createServer((req, res) => {
    const origin = req.headers.origin
    if (origin && !isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden: untrusted origin' }))
      return
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders(origin),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      })
      res.end()
      return
    }

    const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
    const pathname = url.pathname
    const rawSessionId = url.searchParams.get('sessionId')
    if (rawSessionId && !sanitizeSessionId(rawSessionId)) {
      res.writeHead(400, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
      res.end(JSON.stringify({ error: 'Invalid sessionId' }))
      return
    }
    const sessionId = rawSessionId ? sanitizeSessionId(rawSessionId) : null

    const queryCwd = url.searchParams.get('cwd')
    if (queryCwd && !isWithinAllowedRoots(queryCwd, trustedRoots)) {
      res.writeHead(403, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
      res.end(JSON.stringify({ error: 'Forbidden: disallowed cwd path' }))
      return
    }

    const cwd = queryCwd || findStateRoot(repoRoot)
    const engine = new TeamEngine(cwd, sessionId)

    if (pathname === '/api/state' || pathname === '/api/supergraph/team/state') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...corsHeaders(origin)
      })
      let state = engine._loadState(sessionId)
      if (!sessionId && (!state || !state.mission || (Array.isArray(state.tasks) && state.tasks.length === 0))) {
        const fallback = engine._loadState(null)
        if (fallback && fallback.mission) {
          state = fallback
        }
      }
      res.end(JSON.stringify(state))
      return
    }

    if (pathname === '/api/init-demo' && req.method === 'POST') {
      try {
        const demoEngine = new TeamEngine(cwd, sessionId)
        demoEngine.initMission({
          objective: 'Tái cấu trúc Kiến trúc Multi-Agent & Git Worktree Isolation',
          baseBranch: 'main',
          sessionId: sessionId || null
        })
        demoEngine.createTask({
          id: 'task-1-schema',
          title: 'Thiết kế Data Contract & Schema định nghĩa DAG Wave',
          wave: 1,
          dependencies: [],
          writeScopes: ['packages/core/src/schema.ts']
        })
        demoEngine.createTask({
          id: 'task-2-engine',
          title: 'Xây dựng TeamEngine core & State Machine',
          wave: 1,
          dependencies: [],
          writeScopes: ['packages/core/src/engine.ts']
        })
        demoEngine.createTask({
          id: 'task-3-worktree',
          title: 'Tích hợp Git Worktree Isolation & Merge Lock',
          wave: 2,
          dependencies: ['task-1-schema'],
          writeScopes: ['packages/core/src/worktree.ts']
        })
        demoEngine.createTask({
          id: 'task-4-mcp',
          title: 'Xây dựng MCP Server & Live Monitor Bridge',
          wave: 2,
          dependencies: ['task-2-engine'],
          writeScopes: ['packages/core/src/mcp-server.ts']
        })

        demoEngine.markMerged({ taskId: 'task-1-schema' })
        demoEngine.claimTask({ taskId: 'task-2-engine', workerId: 'agent-beta' })
        demoEngine.recordRed({ taskId: 'task-2-engine', testOutput: 'FAIL: Task state machine transition invalid' })
        demoEngine.recordGreen({
          taskId: 'task-2-engine',
          testOutput: 'PASS: 12 tests passed',
          diff: 'diff --git a/engine.ts b/engine.ts\n+ state machine tests green'
        })
        demoEngine.markMerged({ taskId: 'task-2-engine' })

        demoEngine.claimTask({ taskId: 'task-3-worktree', workerId: 'agent-gamma' })
        demoEngine.recordRed({ taskId: 'task-3-worktree', testOutput: 'FAIL: git worktree add failed with exit code 1\n  fatal: invalid reference: HEAD' })

        demoEngine.claimTask({ taskId: 'task-4-mcp', workerId: 'agent-delta' })

        if (sessionId) {
          const s = demoEngine._loadState(sessionId)
          demoEngine._saveState(s, null)
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
        res.end(JSON.stringify({ error: err.message }))
        return
      }

      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
      res.end(JSON.stringify({ success: true }))
      return
    }

    if (pathname === '/api/task/merge' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}')
          if (!payload.taskId) {
            res.writeHead(400, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
            res.end(JSON.stringify({ error: 'taskId is required' }))
            return
          }
          const task = engine.markMerged({ taskId: payload.taskId })
          res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
          res.end(JSON.stringify({ success: true, task }))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
          res.end(JSON.stringify({ error: err.message }))
        }
      })
      return
    }

    if (pathname === '/api/reset' && req.method === 'POST') {
      try {
        const resetEngine = new TeamEngine(cwd, sessionId)
        if (sessionId) {
          const s1 = resetEngine._loadState(sessionId)
          s1.mission = null
          s1.tasks = []
          resetEngine._saveState(s1, sessionId)
        }
        const s2 = resetEngine._loadState(null)
        s2.mission = null
        s2.tasks = []
        resetEngine._saveState(s2, null)
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
        res.end(JSON.stringify({ error: err.message }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders(origin) })
      res.end(JSON.stringify({ success: true }))
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      ...corsHeaders(origin)
    })
    res.end(getTeamUiHtml())
  })
}

function openBrowser(url) {
  const start = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  try {
    exec(`${start} ${url}`, () => {})
  } catch {}
}

const isEntrypoint = Boolean(process.argv[1]) && (() => {
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
})()

if (isEntrypoint) {
  const server = createTeamUiServer({ repoRoot: process.cwd() })

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[Supergraph Team UI] Already running at http://127.0.0.1:${PORT}`)
      if (process.argv.includes('--open')) {
        openBrowser(`http://127.0.0.1:${PORT}`)
      }
      process.exit(0)
    } else {
      console.error(`[Supergraph Team UI] Server error:`, err)
      process.exit(1)
    }
  })

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[Supergraph Team UI] Running at http://127.0.0.1:${PORT}`)
    if (process.argv.includes('--open')) {
      openBrowser(`http://127.0.0.1:${PORT}`)
    }
  })
}
