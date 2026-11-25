import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

test('git-tracked symlinks are all relative and valid', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)

  const absoluteLinks = []
  const brokenLinks = []

  for (const rel of tracked) {
    const full = path.join(repoRoot, rel)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      continue
    }
    if (!stat.isSymbolicLink()) continue
    const target = fs.readlinkSync(full)
    if (path.isAbsolute(target)) {
      absoluteLinks.push(`${rel} -> ${target}`)
    }
    if (!fs.existsSync(full)) {
      brokenLinks.push(`${rel} -> ${target}`)
    }
  }

  assert.deepEqual(absoluteLinks, [], `Found absolute symlinks tracked in git:\n${absoluteLinks.join('\n')}`)
  assert.deepEqual(brokenLinks, [], `Found broken symlinks tracked in git:\n${brokenLinks.join('\n')}`)
})

test('.opencode/skills has 1:1 parity with plugins/supergraph/skills', () => {
  const pluginSkills = fs
    .readdirSync(path.join(repoRoot, 'plugins/supergraph/skills'), { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort()

  const opencodeSkills = fs
    .readdirSync(path.join(repoRoot, '.opencode/skills'))
    .sort()

  assert.deepEqual(opencodeSkills, pluginSkills)
})

test('runtime code contains zero hardcoded personal /Users/ paths', () => {
  const runtimeFiles = [
    'plugins/supergraph/index.js',
    'plugins/supergraph/client.js',
    'plugins/supergraph/skills/video-demo/engine/studio/voice.ts'
  ]
  for (const dir of ['plugins/supergraph/bin', 'plugins/supergraph/team', 'plugins/supergraph/src']) {
    const absDir = path.join(repoRoot, dir)
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (/\.(js|mjs|ts|sh)$/.test(ent.name)) runtimeFiles.push(path.relative(repoRoot, p))
      }
    }
    walk(absDir)
  }

  const hits = []
  for (const rel of runtimeFiles) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    if (/\/Users\/[A-Za-z0-9._-]+\//.test(content)) {
      hits.push(rel)
    }
  }

  assert.deepEqual(hits, [], `Found hardcoded /Users/ paths in runtime files: ${hits.join(', ')}`)
})

test('Claude .mcp.json resolves bundled node MCP servers via CLAUDE_PLUGIN_ROOT', () => {
  const mcp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugins/supergraph/.mcp.json'), 'utf8'))
  for (const [server, script] of [
    ['supergraph-team', 'bin/sg-team-mcp.js'],
    ['supergraph-browser', 'bin/sg-browser-mcp.js'],
    ['supergraph-wda', 'bin/sg-wda-mcp.js'],
    ['supergraph-uiautomator2', 'bin/sg-uiautomator2-mcp.js']
  ]) {
    assert.deepEqual(
      mcp.mcpServers?.[server]?.args,
      [`\${CLAUDE_PLUGIN_ROOT}/${script}`],
      `plugins/supergraph/.mcp.json ${server} must use \${CLAUDE_PLUGIN_ROOT}/${script}`
    )
  }
})

test('root .dsh-plugin/cordis.patch.yml includes supergraph plugin entry matching bundled patch', () => {
  const rootPatch = fs.readFileSync(path.join(repoRoot, '.dsh-plugin/cordis.patch.yml'), 'utf8')
  assert.ok(
    rootPatch.includes('id: supergraph') && rootPatch.includes('name: supergraph'),
    '.dsh-plugin/cordis.patch.yml must include id: supergraph and name: supergraph'
  )
})

test('package metadata, lockfile version, and bump-version.sh stay aligned', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const pluginPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugins/supergraph/package.json'), 'utf8'))
  const lockfile = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'))
  const bumpScript = fs.readFileSync(path.join(repoRoot, 'bump-version.sh'), 'utf8')

  assert.equal(pluginPkg.version, rootPkg.version)
  assert.equal(lockfile.version, rootPkg.version, 'package-lock.json version must match package.json')
  assert.equal(lockfile.packages?.['']?.version, rootPkg.version, 'package-lock.json packages[""].version must match package.json')
  assert.ok(pluginPkg.dependencies?.['agent-browser'], 'plugins/supergraph/package.json must declare agent-browser dependency')

  const requiredFiles = [
    'agents',
    'hooks',
    'hooks.json',
    'mcp_config.json',
    'plugin.json',
    'extensions',
    'scripts',
    'themes',
    '.claude-plugin',
    '.codex-plugin',
    '.dsh-plugin',
    '.opencode-plugin'
  ]
  for (const entry of requiredFiles) {
    assert.ok(pluginPkg.files?.includes(entry), `plugins/supergraph/package.json files missing ${entry}`)
  }

  assert.ok(bumpScript.includes('package-lock.json'), 'bump-version.sh must update package-lock.json')
})
