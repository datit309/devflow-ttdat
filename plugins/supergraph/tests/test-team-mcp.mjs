import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TeamMcpServer } from '../team/mcp-server.js'

test('TeamMcpServer - protocol handling & tools lifecycle', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-mcp-test-'))
  t.after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true })
  })

  execSync('git init -b main', { cwd: tmpRepo })
  execSync('git config user.email "test@example.com"', { cwd: tmpRepo })
  execSync('git config user.name "Tester"', { cwd: tmpRepo })
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Main Repo\n')
  execSync('git add . && git commit -m "initial commit"', { cwd: tmpRepo })

  const server = new TeamMcpServer(tmpRepo)

  // 1. Initialize
  const initRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'test-client', version: '1.0' } }
  })
  assert.equal(initRes.result.serverInfo.name, 'supergraph-team')

  // 2. Tools list
  const listRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  })
  const tools = listRes.result.tools
  assert.ok(tools.some(t => t.name === 'sg_team_init'))
  assert.ok(tools.some(t => t.name === 'sg_team_ui'))
  assert.ok(tools.some(t => t.name === 'sg_task_claim'))
  assert.ok(tools.some(t => t.name === 'sg_task_verify_merge'))

  // 3. Call sg_team_init
  const callInit = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'sg_team_init',
      arguments: {
        objective: 'Implement OAuth',
        base_branch: 'main'
      }
    }
  })
  assert.equal(callInit.result.isError, false)

  // 4. Call sg_task_create
  const callCreate = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'sg_task_create',
      arguments: {
        id: 'oauth-jwt',
        title: 'Generate JWT tokens',
        wave: 1
      }
    }
  })
  assert.equal(callCreate.result.isError, false)

  // 4b. Call sg_task_create without title (should fallback to id)
  const callCreateNoTitle = await server.handleMessage({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'sg_task_create',
      arguments: {
        id: 'oauth-refresh',
        wave: 2
      }
    }
  })
  assert.equal(callCreateNoTitle.result.isError, false)
  const createdNoTitle = JSON.parse(callCreateNoTitle.result.content[0].text)
  assert.equal(createdNoTitle.title, 'oauth-refresh')

  // 5. Call sg_task_claim (should spawn worktree)
  const callClaim = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'sg_task_claim',
      arguments: {
        task_id: 'oauth-jwt',
        worker_id: 'agent-codex'
      }
    }
  })
  assert.equal(callClaim.result.isError, false)
  const claimData = JSON.parse(callClaim.result.content[0].text)
  assert.equal(claimData.status, 'claimed')
  assert.ok(claimData.worktreeDir && fs.existsSync(claimData.worktreeDir))

  // 5b. Verify worktreeDir & worktreeBranch persisted to disk
  const reloadedAfterClaim = server.engine.getTask('oauth-jwt')
  assert.equal(reloadedAfterClaim.worktreeDir, claimData.worktreeDir, 'worktreeDir must persist to disk')
  assert.equal(reloadedAfterClaim.worktreeBranch, claimData.worktreeBranch, 'worktreeBranch must persist to disk')

  // Make change in worktree
  fs.writeFileSync(path.join(claimData.worktreeDir, 'jwt.js'), 'export const sign = () => "jwt";\n')

  // 6. Record RED
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'sg_task_record_red',
      arguments: {
        task_id: 'oauth-jwt',
        test_output: 'FAIL: sign is not defined'
      }
    }
  })

  // 7. Submit (runs test inside worktree)
  const callSubmit = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'sg_task_submit',
      arguments: {
        task_id: 'oauth-jwt',
        test_cmd: 'node -e "process.exit(0)"'
      }
    }
  })
  assert.equal(callSubmit.result.isError, false)

  // 8. Verify and merge
  const callMerge = await server.handleMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'sg_task_verify_merge',
      arguments: {
        task_id: 'oauth-jwt',
        test_cmd: 'node -e "process.exit(0)"',
        commit_msg: 'feat(oauth): add jwt sign'
      }
    }
  })
  assert.equal(callMerge.result.isError, false)

  // File should now be in main branch
  assert.ok(fs.existsSync(path.join(tmpRepo, 'jwt.js')))

  // 9. Test write_scopes violation enforcement
  await server.executeTool('sg_task_create', {
    id: 'scoped-task',
    title: 'Scoped Task',
    wave: 3,
    write_scopes: ['allowed/*']
  })
  const claimScoped = await server.executeTool('sg_task_claim', {
    task_id: 'scoped-task',
    worker_id: 'worker-strict'
  })
  const claimScopedData = JSON.parse(claimScoped.content[0].text)

  // Write illegal file outside allowed/
  fs.writeFileSync(path.join(claimScopedData.worktreeDir, 'forbidden.js'), 'bad')
  const submitForbidden = await server.executeTool('sg_task_submit', {
    task_id: 'scoped-task'
  })
  assert.equal(submitForbidden.isError, true)
  assert.ok(submitForbidden.content[0].text.includes('[WRITE_SCOPES_VIOLATION]'))

  // Cleanup
  await server.executeTool('sg_worktree_cleanup', { task_id: 'scoped-task' })

  // 10. Test direct task complete
  await server.executeTool('sg_task_create', {
    id: 'direct-complete-task',
    title: 'Direct Complete Task',
    wave: 3
  })
  const completeRes = await server.executeTool('sg_task_complete', {
    task_id: 'direct-complete-task',
    summary: 'Direct commit verification'
  })
  assert.equal(completeRes.isError, false)
  const completedTask = JSON.parse(completeRes.content[0].text)
  assert.equal(completedTask.status, 'merged')
  const reloadedCompleted = server.engine.getTask('direct-complete-task')
  assert.equal(reloadedCompleted.greenOutput, 'Direct commit verification', 'summary greenOutput must persist to disk')

  // 11. Test direct verify_merge without worktree enforces failing test_cmd
  await server.executeTool('sg_task_create', {
    id: 'direct-verify-task',
    title: 'Direct Verify Task',
    wave: 3
  })
  await server.executeTool('sg_task_claim', {
    task_id: 'direct-verify-task',
    worker_id: 'worker-direct',
    auto_worktree: false
  })
  const failedDirectVerify = await server.executeTool('sg_task_verify_merge', {
    task_id: 'direct-verify-task',
    test_cmd: 'node -e "console.error(\'boom\'); process.exit(1)"'
  })
  assert.equal(failedDirectVerify.isError, true, 'failing test_cmd in direct verify_merge must fail')
  assert.notEqual(server.engine.getTask('direct-verify-task').status, 'merged', 'task must NOT be marked merged when test_cmd fails')

  // Signal-killed test_cmd must also fail and NOT merge
  const killedDirectVerify = await server.executeTool('sg_task_verify_merge', {
    task_id: 'direct-verify-task',
    test_cmd: 'node -e "process.kill(process.pid, \'SIGKILL\')"'
  })
  assert.equal(killedDirectVerify.isError, true, 'signal-killed test_cmd must fail')
  assert.notEqual(server.engine.getTask('direct-verify-task').status, 'merged', 'task must NOT be marked merged when test_cmd is killed by signal')

  const passedDirectVerify = await server.executeTool('sg_task_verify_merge', {
    task_id: 'direct-verify-task',
    test_cmd: 'node -e "process.exit(0)"'
  })
  assert.equal(passedDirectVerify.isError, false)
  assert.equal(server.engine.getTask('direct-verify-task').status, 'merged')

  // 12. Invalid session_id must fail without poisoning server.sessionId
  const prevSid = server.sessionId
  const poisonedCall = await server.handleMessage({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: {
      name: 'sg_team_init',
      arguments: { objective: 'Evil', session_id: '../../evil' }
    }
  })
  assert.equal(poisonedCall.result.isError, true)
  assert.equal(server.sessionId, prevSid, 'invalid session_id must not poison server.sessionId')
  assert.equal(server.engine.sessionId, prevSid, 'invalid session_id must not poison engine.sessionId')
})

test('TeamMcpServer - stdio binary integration', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-mcp-bin-'))
  t.after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true })
  })

  execSync('git init -b main', { cwd: tmpRepo })
  execSync('git config user.email "test@example.com"', { cwd: tmpRepo })
  execSync('git config user.name "Tester"', { cwd: tmpRepo })
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Main Repo\n')
  execSync('git add . && git commit -m "initial commit"', { cwd: tmpRepo })

  const binPath = path.resolve(fileURLToPath(import.meta.url), '../../bin/sg-team-mcp.js')
  const child = spawn('node', [binPath], {
    cwd: tmpRepo,
    stdio: ['pipe', 'pipe', 'inherit']
  })

  t.after(() => {
    child.kill()
  })

  const send = (req) => {
    child.stdin.write(JSON.stringify(req) + '\n')
  }

  const responsePromise = new Promise((resolve) => {
    child.stdout.once('data', (data) => {
      resolve(JSON.parse(data.toString().trim()))
    })
  })

  send({
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: {}
  })

  const res = await responsePromise
  assert.equal(res.id, 10)
  assert.equal(res.result.serverInfo.name, 'supergraph-team')
})
