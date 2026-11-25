import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function sanitizeSessionId(sid) {
  if (typeof sid !== 'string') return null
  if (!SESSION_ID_RE.test(sid) || sid.includes('..')) return null
  return sid
}

export function isAllowedOrigin(origin) {
  if (!origin) return true
  try {
    const u = new URL(origin)
    if (u.protocol === 'chrome-extension:') return true
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]')
    ) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function resolveCanonicalPath(p) {
  const abs = path.resolve(p)
  const missing = []
  let cur = abs
  while (true) {
    try {
      const real = fs.realpathSync(cur)
      return missing.length ? path.join(real, ...missing.reverse()) : real
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      missing.push(path.basename(cur))
      cur = parent
    }
  }
}

export function isWithinAllowedRoots(targetPath, allowedRoots = []) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false
  const resolvedTarget = resolveCanonicalPath(targetPath)
  for (const root of allowedRoots) {
    if (!root) continue
    const resolvedRoot = resolveCanonicalPath(root)
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
    if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(prefix)) {
      return true
    }
  }
  return false
}

export class TeamEngine {
  constructor(repoRoot = process.cwd(), sessionId = null) {
    this.repoRoot = repoRoot || process.cwd()
    this.sessionId = sessionId !== undefined ? sessionId : (process.env.DSH_SESSION_ID || null)
    this.stateDir = path.join(this.repoRoot, '.supergraph', 'team')
    this.sessionsDir = path.join(this.stateDir, 'sessions')
    this.statePath = path.join(this.stateDir, 'state.json')
  }

  _getSessionStatePath(sid) {
    const raw = sid !== undefined ? sid : this.sessionId
    if (!raw) return null
    const safe = sanitizeSessionId(raw)
    if (!safe) return null
    const resolvedBase = path.resolve(this.sessionsDir)
    const candidate = path.resolve(resolvedBase, `${safe}.json`)
    if (!candidate.startsWith(resolvedBase + path.sep)) return null
    return candidate
  }

  _loadState(sid) {
    const rawSid = sid !== undefined ? sid : this.sessionId
    if (rawSid && !sanitizeSessionId(rawSid)) {
      return {
        mission: null,
        tasks: []
      }
    }
    const sessionPath = this._getSessionStatePath(rawSid)
    if (sessionPath && fs.existsSync(sessionPath)) {
      try {
        const raw = fs.readFileSync(sessionPath, 'utf8')
        return JSON.parse(raw)
      } catch {}
    }
    if (!fs.existsSync(this.statePath)) {
      return {
        mission: null,
        tasks: []
      }
    }
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8')
      const parsed = JSON.parse(raw)
      const targetSid = rawSid
      if (targetSid && parsed?.mission?.sessionId && parsed.mission.sessionId !== targetSid) {
        return {
          mission: null,
          tasks: []
        }
      }
      return parsed
    } catch {
      return {
        mission: null,
        tasks: []
      }
    }
  }

  _saveState(state, sid) {
    const rawSid = sid !== undefined ? sid : this.sessionId
    if (rawSid && !sanitizeSessionId(rawSid)) {
      throw new Error(`Invalid sessionId: ${rawSid}`)
    }
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true })
    }
    const sessionPath = this._getSessionStatePath(rawSid)
    if (sessionPath) {
      if (!fs.existsSync(this.sessionsDir)) {
        fs.mkdirSync(this.sessionsDir, { recursive: true })
      }
      const tmp = `${sessionPath}.${crypto.randomBytes(4).toString('hex')}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      fs.renameSync(tmp, sessionPath)
    }
    const tmp = `${this.statePath}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, this.statePath)
  }

  initMission({ objective, baseBranch = 'HEAD', sessionId = null }) {
    const targetSid = sessionId || this.sessionId || process.env.DSH_SESSION_ID || null
    if (targetSid && !sanitizeSessionId(targetSid)) {
      throw new Error(`Invalid sessionId: ${targetSid}`)
    }
    if (targetSid) {
      this.sessionId = targetSid
    }
    const id = `mission-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
    const mission = {
      id,
      sessionId: targetSid,
      objective,
      baseBranch,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    const state = {
      mission,
      tasks: []
    }
    this._saveState(state, targetSid)
    return mission
  }

  getMission() {
    return this._loadState().mission
  }

  createTask({ id, title, description = '', wave = 1, dependencies = [], writeScopes = [] }) {
    const state = this._loadState()
    if (state.tasks.some(t => t.id === id)) {
      throw new Error(`Task with id '${id}' already exists`)
    }
    const task = {
      id,
      title,
      description,
      wave: Number(wave) || 1,
      dependencies: Array.isArray(dependencies) ? dependencies : [],
      writeScopes: Array.isArray(writeScopes) ? writeScopes : [],
      status: 'pending',
      assignedTo: null,
      redOutput: '',
      greenOutput: '',
      diff: '',
      worktreeDir: null,
      worktreeBranch: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    state.tasks.push(task)
    this._saveState(state)
    return task
  }

  getTasks() {
    return this._loadState().tasks
  }

  getTask(taskId) {
    const state = this._loadState()
    return state.tasks.find(t => t.id === taskId) || null
  }

  claimTask({ taskId, workerId }) {
    const state = this._loadState()
    const task = state.tasks.find(t => t.id === taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }

    // Check unsatisfied dependencies
    for (const depId of task.dependencies) {
      const dep = state.tasks.find(t => t.id === depId)
      if (!dep || dep.status !== 'merged') {
        throw new Error(`Dependencies not satisfied: '${depId}' is not merged yet`)
      }
    }

    task.status = 'claimed'
    task.assignedTo = workerId
    task.updatedAt = Date.now()
    this._saveState(state)
    return task
  }

  recordRed({ taskId, testOutput }) {
    const state = this._loadState()
    const task = state.tasks.find(t => t.id === taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    task.status = 'red_tested'
    task.redOutput = testOutput || ''
    task.updatedAt = Date.now()
    this._saveState(state)
    return task
  }

  recordGreen({ taskId, testOutput, diff = '' }) {
    const state = this._loadState()
    const task = state.tasks.find(t => t.id === taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    task.status = 'green'
    task.greenOutput = testOutput || ''
    task.diff = diff || ''
    task.updatedAt = Date.now()
    this._saveState(state)
    return task
  }

  markMerged(arg) {
    const taskId = typeof arg === 'object' && arg !== null ? arg.taskId : arg
    const state = this._loadState()
    const task = state.tasks.find(t => t.id === taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    task.status = 'merged'
    task.updatedAt = Date.now()
    this._saveState(state)
    return task
  }

  updateTask(taskId, patch = {}) {
    const state = this._loadState()
    const task = state.tasks.find(t => t.id === taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    const allowed = ['worktreeDir', 'worktreeBranch', 'greenOutput', 'redOutput', 'diff', 'assignedTo', 'status']
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        task[key] = patch[key]
      }
    }
    task.updatedAt = Date.now()
    this._saveState(state)
    return task
  }

  getWaveStatus() {
    const state = this._loadState()
    const waves = {}
    for (const t of state.tasks) {
      const w = t.wave || 1
      if (!waves[w]) waves[w] = { wave: w, tasks: [] }
      const ready = t.status === 'pending' && t.dependencies.every(d => {
        const dep = state.tasks.find(x => x.id === d)
        return dep && dep.status === 'merged'
      })
      waves[w].tasks.push({
        ...t,
        ready
      })
    }
    return {
      mission: state.mission,
      waves
    }
  }
}
