# Plan: Supergraph Plugin Audit Remediation (Critical + High)

Date: 2026-11-25
Status: completed
Review: Approved

## Environment Context

- Repository: `/Users/trantandat/GIC/Freelancer/supergraph`
- Language / Runtime: Node.js ESM (`type: "module"`), Bash scripts, JSON/YAML plugin manifests
- Current Branch: `master` (execute on branch `fix/plugin-audit-remediation` or `master` per user approval)
- Test Commands:
  - Node suite: `npm test` (`node --test plugins/supergraph/tests/*.mjs`)
  - Shell suite: `for f in plugins/supergraph/tests/test-*.sh; do bash "$f"; done`
- Lint / Syntax Command: `node --check <changed.js> && bash -n <changed.sh>`
- Format / Build Commands: none
- Commit Style: Conventional Commits (`fix(scope): ...`, `chore(scope): ...`)
- Graph Context (`codebase-memory-mcp`, project `Users-trantandat-GIC-Freelancer-supergraph`, indexed `2026-11-12T03:20:48Z`, 16,046 nodes / 34,217 edges):
  - `TeamEngine` inbound callers (5): `plugins/supergraph/bin/sg-team-status.js`, `plugins/supergraph/bin/sg-team-ui.js`, `plugins/supergraph/team/mcp-server.js`, `plugins/supergraph/tests/test-team-engine.mjs`, `plugins/supergraph/tests/test-team-session-isolation.mjs`
  - `TeamMcpServer` inbound callers (3): `plugins/supergraph/bin/sg-team-mcp.js`, `plugins/supergraph/tests/test-team-mcp.mjs`, `plugins/supergraph/tests/test-team-e2e-simulation.mjs`
  - No hub/bridge hotspots touched (repo hotspots are confined to `video-shotcraft` demos and `WdaClient.request`).
  - Coverage caveat: `.dsh-plugin/cordis.patch.yml` flagged `metadata_changed`; verified directly from disk.

## Analysis Decisions

- Approach: Targeted remediation of all Critical and High audit findings in 5 modular, independently verifiable tasks across 4 waves, with strict TDD regression tests for every fix.
- Alternatives considered:
  - Removing `.codex-plugin` / `.opencode` symlinks from git completely vs converting to relative symlinks → Chose relative symlinks so repo checkout continues working out-of-the-box for Codex/OpenCode while remaining 100% portable across machines.
  - Adding `sg-*-mcp` bin names to `.codex-plugin/.mcp.json` and `opencode.json` → Deferred because `install.sh` does not install global npm bins into `PATH`; adding unresolved commands would break Codex/OpenCode startup. Fix Claude `.mcp.json` with `${CLAUDE_PLUGIN_ROOT}` and align DSH `.dsh-plugin/cordis.patch.yml`.
- Persona Check Verdict: **GO** (Architect: clean shared helpers, zero new coupling; Security: closes arbitrary `.json` file read + CSRF + removes personal paths + strict IPv6/symlink/dotdot validation; Performance: negligible; UX: `--dry-run` truly non-mutating).

## Architecture & Contracts

1. **Dry-run Installer Contract (`plugins/supergraph/install.sh`)**:
   - When `--dry-run` is active (`dry_run=1`), ZERO filesystem mutations or external installer invocations (`install-extension.sh`) execute; print a `[DRY RUN]` note instead.
   - Support `SUPERGRAPH_SKIP_EXTENSION=1` so automated tests and headless CI can run real platform installs without mutating Chrome External Extensions or macOS LaunchAgents in the real user `$HOME`.
2. **Session ID, Origin & Path Safety Contract (`plugins/supergraph/team/engine.js`, `index.js`, `bin/sg-team-ui.js`)**:
   - `sanitizeSessionId(sid)`: accepts only strings matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` that do NOT contain `'..'`. Returns normalized string or `null`.
   - `TeamEngine._getSessionStatePath(sid)` enforces `sanitizeSessionId` and verifies `path.resolve(sessionPath).startsWith(path.resolve(this.sessionsDir) + path.sep)`.
   - `TeamEngine._loadState(sid)`: if an explicit non-empty `sid` is provided and fails `sanitizeSessionId`, MUST return `{ mission: null, tasks: [] }` (never fall back to shared `state.json`).
   - `TeamEngine._saveState(state, sid)`: if an explicit non-empty `sid` is provided and fails `sanitizeSessionId`, MUST throw `Invalid sessionId` (never silently overwrite shared `state.json`).
   - `isAllowedOrigin(origin)`: returns `true` only when `!origin`, `u.protocol === 'chrome-extension:'`, or `(u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)`. Rejects `Origin: null` and any non-localhost domain.
   - Local HTTP endpoints (`/api/supergraph/team/ui`, `/api/supergraph/team/state` in `index.js`, and all routes in `sg-team-ui.js`):
     - Reject untrusted `Origin` with HTTP `403`.
     - Handle `OPTIONS` preflight with `204` for allowed origins.
     - Reflect validated `Origin` in `Access-Control-Allow-Origin` (omit header when no `Origin` present; NEVER send `*`).
     - If `?sessionId=` is provided and fails `sanitizeSessionId`, return HTTP `400` JSON error.
   - `isWithinAllowedRoots(targetPath, allowedRoots)`: resolves symlinks via `fs.realpathSync` (falling back to `path.resolve` if non-existent) and checks `resolved === root || resolved.startsWith(root + path.sep)` to prevent sibling-prefix and symlink escapes.
   - `index.js` restricts `?cwd=` to registered workspaces (`workspaceRegistry`, `process.cwd()`, `defaultRoot`); `sg-team-ui.js` removes all hardcoded `/Users/trantandat/...` paths and restricts `?cwd=` to `[repoRoot, process.env.DSH_WORKSPACE, process.cwd()]`.
3. **Team MCP State Persistence & Verification Gate Contract (`plugins/supergraph/team/mcp-server.js`, `team/engine.js`)**:
   - `TeamEngine.updateTask(taskId, patch)` loads current state, merges allowed fields onto the matching task, updates `updatedAt`, and persists atomically.
   - `sg_task_claim` persists `worktreeDir` and `worktreeBranch` via `this.engine.updateTask(...)`.
   - `sg_task_complete` persists `greenOutput` (when `args.summary` is provided) via `this.engine.updateTask(...)`.
   - `sg_task_verify_merge` when `!hasWorktree` runs `args.test_cmd` synchronously via `spawnSync(args.test_cmd, { cwd: this.repoRoot, shell: true, encoding: 'utf8' })`; if `(res.status ?? 1) !== 0`, returns `{ isError: true, content: [...] }` and MUST NOT call `markMerged`.
4. **Portability & Packaging Contract**:
   - Zero absolute symlinks and zero broken symlinks tracked in git.
   - `.opencode/skills/` has 1:1 relative symlink parity with `plugins/supergraph/skills/` (44/44).
   - Zero hardcoded `/Users/` personal paths in runtime code (`plugins/supergraph/{bin,team,src,skills/video-demo/engine,index.js,client.js}`).
   - `plugins/supergraph/.mcp.json` references bundled MCP scripts via `${CLAUDE_PLUGIN_ROOT}/bin/sg-*.js`.
   - `.dsh-plugin/cordis.patch.yml` includes `id: supergraph` / `name: supergraph` matching `plugins/supergraph/.dsh-plugin/cordis.patch.yml`.
   - `plugins/supergraph/package.json` declares `dependencies["agent-browser"]` and complete `files` list; `package-lock.json` top-level `version` and `packages[""].version` match `package.json` (`2.4.0`), and `bump-version.sh` updates both fields in `package-lock.json`.

---

## Task 1: Fix `install.sh --dry-run` side effects and isolate DSH installer test
Wave: 1
Status: completed
Risk: low
Dependencies: none
Model: flash

Files:
- Modify: plugins/supergraph/install.sh
- Modify: plugins/supergraph/tests/test-dsh-installer.sh

Blast radius:
- plugins/supergraph/install.sh
- plugins/supergraph/tests/test-dsh-installer.sh

Acceptance:
- `plugins/supergraph/install.sh --platform dsh --dry-run` never executes `install-extension.sh` and creates zero files in mocked `$HOME`.
- `SUPERGRAPH_SKIP_EXTENSION=1` skips Chrome Relay extension installation during real install.
- `bash plugins/supergraph/tests/test-dsh-installer.sh` passes cleanly with zero side effects on real `$HOME` or `launchctl`.

TDD:
- Behavior: `--dry-run` leaves mocked `$HOME` completely untouched; `SUPERGRAPH_SKIP_EXTENSION=1` isolates real DSH install tests.
- Test file: plugins/supergraph/tests/test-dsh-installer.sh
- Test name: test_dry_run & test_real_install_and_idempotency
- 🔴 RED command: `bash plugins/supergraph/tests/test-dsh-installer.sh`
- Expected 🔴 RED failure: `install-extension.sh` runs during `--dry-run` and creates files under mocked `$TMP/dry_home`.
- Minimal 🟢 GREEN change: Guard `_ext_installer` in `plugins/supergraph/install.sh` with `[ "$dry_run" -eq 0 ] && [ "${SUPERGRAPH_SKIP_EXTENSION:-0}" != "1" ]`, print `[DRY RUN]` notice when `dry_run=1`, and isolate `HOME` + stub `launchctl` in `test-dsh-installer.sh`.
- Refactor candidates: none
- Mocking: isolated `HOME="$TMP/..."` and no-op `launchctl` stub on `PATH` inside `test-dsh-installer.sh`.

Steps:
1. 🔴 RED: Update `plugins/supergraph/tests/test-dsh-installer.sh` to isolate `HOME`, stub `launchctl`, assert zero files created in `$TMP/dry_home` on `--dry-run`, and pass `SUPERGRAPH_SKIP_EXTENSION=1` in real install.
   Command: `bash plugins/supergraph/tests/test-dsh-installer.sh`
   Expected: FAIL
2. 🟢 GREEN: Guard `_ext_installer` execution in `plugins/supergraph/install.sh`.
   Command: `bash plugins/supergraph/tests/test-dsh-installer.sh`
   Expected: PASS
3. REFACTOR: none
4. VERIFY:
   - `bash plugins/supergraph/tests/test-dsh-installer.sh`
   - `bash -n plugins/supergraph/install.sh plugins/supergraph/tests/test-dsh-installer.sh`

Checkpoint:
- Files: plugins/supergraph/install.sh plugins/supergraph/tests/test-dsh-installer.sh
- Commit: fix(installer): skip chrome extension installer during dry-run and support opt-out

## Task 2: Fix TeamEngine sessionId sanitization and 3 TeamMcpServer bugs
Wave: 1
Status: completed
Risk: medium
Dependencies: none
Model: inherit

Files:
- Modify: plugins/supergraph/team/engine.js
- Modify: plugins/supergraph/team/mcp-server.js
- Modify: plugins/supergraph/tests/test-team-mcp.mjs
- Modify: plugins/supergraph/tests/test-team-session-isolation.mjs

Blast radius:
- plugins/supergraph/team/engine.js
- plugins/supergraph/team/mcp-server.js
- plugins/supergraph/bin/sg-team-ui.js
- plugins/supergraph/bin/sg-team-status.js
- plugins/supergraph/tests/test-team-engine.mjs
- plugins/supergraph/tests/test-team-mcp.mjs
- plugins/supergraph/tests/test-team-session-isolation.mjs
- plugins/supergraph/tests/test-team-e2e-simulation.mjs

Acceptance:
- `sanitizeSessionId` rejects `..`, `.`, `../../etc/passwd`, `a/b`, empty strings, and strings >128 chars; accepts `session-A_1.0`.
- `TeamEngine._loadState('../../etc/passwd')` returns `{ mission: null, tasks: [] }` (does not leak `state.json`), and `_saveState(state, '../../evil')` throws.
- After `sg_task_claim`, a fresh `new TeamEngine(tmpRepo).getTask(id)` has persisted `worktreeDir` and `worktreeBranch`.
- After `sg_task_complete` with `summary`, a fresh `new TeamEngine(tmpRepo).getTask(id)` has persisted `greenOutput === summary`.
- `sg_task_verify_merge` without a worktree (`auto_worktree: false`) runs `test_cmd` synchronously; when `test_cmd` fails (`node -e "process.exit(1)"`), returns `isError: true` and keeps task unmerged.

TDD:
- Behavior: sessionId traversal blocked without fallback; claim/complete persist fields to disk; direct verify_merge blocks failing tests.
- Test file: plugins/supergraph/tests/test-team-mcp.mjs, plugins/supergraph/tests/test-team-session-isolation.mjs
- Test name: persistence after claim/complete, direct verify_merge fails on failing test_cmd, TeamEngine rejects traversal sessionId without state.json fallback
- 🔴 RED command: `node --test plugins/supergraph/tests/test-team-mcp.mjs plugins/supergraph/tests/test-team-session-isolation.mjs`
- Expected 🔴 RED failure: `worktreeDir` is `null` on reload, `greenOutput` is empty on reload, failing `test_cmd` still merges task, invalid `sessionId` resolves outside `sessionsDir` or falls back to `state.json`.
- Minimal 🟢 GREEN change: Export `sanitizeSessionId`, harden `_getSessionStatePath`/`_loadState`/`_saveState`, add `updateTask(taskId, patch)` in `engine.js`; use `updateTask` in `mcp-server.js` (`sg_task_claim`, `sg_task_complete`) and `spawnSync` with exit-code check in `sg_task_verify_merge` (`!hasWorktree`).
- Refactor candidates: none
- Mocking: none

Steps:
1. 🔴 RED: Add failing tests to `test-team-mcp.mjs` and `test-team-session-isolation.mjs`.
   Command: `node --test plugins/supergraph/tests/test-team-mcp.mjs plugins/supergraph/tests/test-team-session-isolation.mjs`
   Expected: FAIL
2. 🟢 GREEN: Implement `sanitizeSessionId`, `updateTask`, hardened `_loadState`/`_saveState` in `engine.js`, and fix `sg_task_claim`, `sg_task_complete`, `sg_task_verify_merge` in `mcp-server.js`.
   Command: `node --test plugins/supergraph/tests/test-team-mcp.mjs plugins/supergraph/tests/test-team-session-isolation.mjs`
   Expected: PASS
3. REFACTOR: none
4. VERIFY:
   - `node --test plugins/supergraph/tests/test-team-*.mjs`
   - `node --check plugins/supergraph/team/engine.js plugins/supergraph/team/mcp-server.js`

Checkpoint:
- Files: plugins/supergraph/team/engine.js plugins/supergraph/team/mcp-server.js plugins/supergraph/tests/test-team-mcp.mjs plugins/supergraph/tests/test-team-session-isolation.mjs
- Commit: fix(team): persist claim/complete state, enforce direct verify test gate, sanitize sessionId

## Task 3: Fix Path Traversal, CORS/CSRF, hardcoded paths, and `/api/init-demo` in `index.js` and `sg-team-ui.js`
Wave: 2
Status: completed
Risk: medium
Dependencies: Task 2
Model: inherit

Files:
- Modify: plugins/supergraph/index.js
- Modify: plugins/supergraph/bin/sg-team-ui.js
- Create: plugins/supergraph/tests/test-team-ui-security.mjs

Blast radius:
- plugins/supergraph/index.js
- plugins/supergraph/bin/sg-team-ui.js
- plugins/supergraph/tests/test-dsh-plugin.mjs
- plugins/supergraph/tests/test-team-ui-security.mjs

Acceptance:
- `index.js` `/api/supergraph/team/ui` and `/api/supergraph/team/state` reject untrusted `Origin` (including `Origin: null` and `https://evil.example`) with `403`, accept `http://localhost:*` / `http://127.0.0.1:*` / `http://[::1]:*` / `chrome-extension://*`, reject invalid `sessionId` (traversal, `..`, `.`) with `400`, and restrict `?cwd=` to registered workspace roots via `realpathSync` + `path.sep` containment.
- `sg-team-ui.js` contains zero hardcoded `/Users/` paths, rejects untrusted `Origin` with `403`, handles `OPTIONS` preflight with `204`, rejects invalid `sessionId` with `400`, restricts `?cwd=` to allowed roots, exports `createTeamUiServer({ repoRoot })`, guards auto-listen behind CLI entrypoint check, and `/api/init-demo` creates all 4 tasks (`task-1-schema`, `task-2-engine`, `task-3-worktree`, `task-4-mcp`).

TDD:
- Behavior: Local HTTP endpoints enforce strict origin whitelist, block path traversal and sibling-prefix/symlink cwd escape, and `/api/init-demo` creates all 4 tasks.
- Test file: plugins/supergraph/tests/test-team-ui-security.mjs
- Test name: DSH routes and sg-team-ui enforce origin whitelist, block path traversal and untrusted cwd, and init-demo creates 4 tasks
- 🔴 RED command: `node --test plugins/supergraph/tests/test-team-ui-security.mjs`
- Expected 🔴 RED failure: Traversal `sessionId` leaks outside JSON file, untrusted `Origin: https://evil.example` gets 200 with `ACAO: *`, `/api/init-demo` fails to create 4 tasks, `createTeamUiServer` not exported.
- Minimal 🟢 GREEN change: Export `isAllowedOrigin` & `isWithinAllowedRoots` (or place in `team/engine.js` / shared helper), apply in `index.js` and `sg-team-ui.js`, remove hardcoded `/Users/trantandat/...`, fix `/api/init-demo` to create `task-3-worktree` and `task-4-mcp`, export `createTeamUiServer`.
- Refactor candidates: none
- Mocking: mock DSH `webServer` + `workspaceRegistry` for `index.js`; real ephemeral HTTP server on port 0 for `sg-team-ui.js`.

Steps:
1. 🔴 RED: Create `plugins/supergraph/tests/test-team-ui-security.mjs` testing `index.js` routes and `sg-team-ui.js` server.
   Command: `node --test plugins/supergraph/tests/test-team-ui-security.mjs`
   Expected: FAIL
2. 🟢 GREEN: Update `plugins/supergraph/index.js` and `plugins/supergraph/bin/sg-team-ui.js`.
   Command: `node --test plugins/supergraph/tests/test-team-ui-security.mjs plugins/supergraph/tests/test-dsh-plugin.mjs`
   Expected: PASS
3. REFACTOR: Verify standalone CLI execution check (`node --check plugins/supergraph/bin/sg-team-ui.js`).
4. VERIFY:
   - `node --test plugins/supergraph/tests/test-team-ui-security.mjs plugins/supergraph/tests/test-dsh-plugin.mjs`
   - `node --check plugins/supergraph/index.js plugins/supergraph/bin/sg-team-ui.js`

Checkpoint:
- Files: plugins/supergraph/index.js plugins/supergraph/bin/sg-team-ui.js plugins/supergraph/tests/test-team-ui-security.mjs
- Commit: fix(security): prevent path traversal and CSRF in team UI and remove personal paths

## Task 4: Convert 50 absolute symlinks to relative, sync `.opencode/skills`, and remove hardcoded python path in `voice.ts`
Wave: 3
Status: completed
Risk: low
Dependencies: Task 3
Model: flash

Files:
- Modify: .codex-plugin/.mcp.json
- Modify: .codex-plugin/agents
- Modify: .codex-plugin/hooks
- Modify: .codex-plugin/plugin.json
- Modify: .codex-plugin/skills
- Modify: .opencode/plugins/supergraph/AGENTS.md
- Modify: .opencode/plugins/supergraph/agents
- Modify: .opencode/plugins/supergraph/opencode.json
- Modify: .opencode/plugins/supergraph/skills
- Modify: .opencode/skills/* (41 existing symlinks converted to relative)
- Create: .opencode/skills/mobile-agent (relative symlink)
- Create: .opencode/skills/video-demo (relative symlink)
- Create: .opencode/skills/video-shotcraft (relative symlink)
- Modify: plugins/supergraph/skills/video-demo/engine/studio/voice.ts
- Create: plugins/supergraph/tests/test-plugin-hygiene.mjs

Blast radius:
- .codex-plugin/*
- .opencode/plugins/supergraph/*
- .opencode/skills/*
- plugins/supergraph/skills/video-demo/engine/studio/voice.ts

Acceptance:
- Zero absolute symlinks and zero broken symlinks tracked in git.
- `.opencode/skills/` contains all 44 skills matching `plugins/supergraph/skills/`.
- `voice.ts` has no `/Users/` hardcoded path (checks `process.env.EDGE_TTS_PYTHON` then `python3`).
- Zero `/Users/` personal paths in runtime code (`plugins/supergraph/{bin,team,src,skills/video-demo/engine,index.js,client.js}`).
- `test-plugin-hygiene.mjs` passes.

TDD:
- Behavior: All git-tracked symlinks are relative & valid, `.opencode/skills` has 100% parity with `plugins/supergraph/skills`, and runtime files contain zero `/Users/` personal paths.
- Test file: plugins/supergraph/tests/test-plugin-hygiene.mjs
- Test name: symlink portability, opencode skill parity, zero hardcoded personal paths
- 🔴 RED command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`
- Expected 🔴 RED failure: 50 absolute symlinks found, 3 missing `.opencode/skills`, hardcoded `/Users/trantandat/` found in `voice.ts`.
- Minimal 🟢 GREEN change: Replace all 50 symlinks with relative targets, add 3 missing `.opencode/skills` relative symlinks, replace hardcoded miniconda path in `voice.ts` with `[process.env.EDGE_TTS_PYTHON, 'python3'].filter(Boolean)`.
- Refactor candidates: none
- Mocking: none

Steps:
1. 🔴 RED: Create `plugins/supergraph/tests/test-plugin-hygiene.mjs` covering symlink portability, `.opencode/skills` parity, and personal path ban.
   Command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`
   Expected: FAIL
2. 🟢 GREEN: Convert `.codex-plugin` and `.opencode` symlinks to relative paths, add `mobile-agent`, `video-demo`, `video-shotcraft` symlinks under `.opencode/skills/`, and update `voice.ts`.
   Command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`
   Expected: PASS
3. REFACTOR: none
4. VERIFY:
   - `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`

Checkpoint:
- Files: .codex-plugin .opencode plugins/supergraph/skills/video-demo/engine/studio/voice.ts plugins/supergraph/tests/test-plugin-hygiene.mjs
- Commit: fix(portability): replace absolute symlinks with relative links and remove personal python path

## Task 5: Align Claude `.mcp.json`, DSH `cordis.patch.yml`, `plugins/supergraph/package.json`, `package-lock.json`, and `bump-version.sh`
Wave: 4
Status: completed
Risk: low
Dependencies: Task 4
Model: flash

Files:
- Modify: plugins/supergraph/.mcp.json
- Modify: .dsh-plugin/cordis.patch.yml
- Modify: plugins/supergraph/package.json
- Modify: package-lock.json
- Modify: bump-version.sh
- Modify: plugins/supergraph/tests/test-plugin-hygiene.mjs

Blast radius:
- plugins/supergraph/.mcp.json
- .dsh-plugin/cordis.patch.yml
- plugins/supergraph/package.json
- package-lock.json
- bump-version.sh
- plugins/supergraph/tests/test-mobile-bundle-registration.mjs
- plugins/supergraph/tests/test-dsh-plugin.mjs
- plugins/supergraph/tests/test-video-demo-skill.mjs

Acceptance:
- `plugins/supergraph/.mcp.json` uses `${CLAUDE_PLUGIN_ROOT}/bin/sg-*.js` for `supergraph-team`, `supergraph-browser`, `supergraph-wda`, `supergraph-uiautomator2`.
- `.dsh-plugin/cordis.patch.yml` includes `id: supergraph` / `name: supergraph` matching `plugins/supergraph/.dsh-plugin/cordis.patch.yml`.
- `plugins/supergraph/package.json` includes `dependencies["agent-browser"]` and lists `agents`, `hooks`, `hooks.json`, `mcp_config.json`, `plugin.json`, `extensions`, `scripts`, `themes`, `.claude-plugin`, `.codex-plugin`, `.dsh-plugin`, `.opencode-plugin` in `files`.
- `package-lock.json` top-level `version` and `packages[""].version` equal `2.4.0`, and `bump-version.sh` updates both `version` and `packages[""].version` when bumping `package-lock.json`.
- `npm test` and shell test contracts pass.

TDD:
- Behavior: Manifest, MCP path resolution, DSH cordis patch, and lockfile version stay consistent.
- Test file: plugins/supergraph/tests/test-plugin-hygiene.mjs
- Test name: claude mcp plugin root paths, dsh cordis parity, package metadata & lockfile version parity
- 🔴 RED command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`
- Expected 🔴 RED failure: `.mcp.json` uses bare `bin/sg-*.js`, `.dsh-plugin/cordis.patch.yml` missing `id: supergraph`, `plugins/supergraph/package.json` missing `agent-browser` / files, `package-lock.json` version `2.3.0 != 2.4.0`.
- Minimal 🟢 GREEN change: Update `.mcp.json`, `.dsh-plugin/cordis.patch.yml`, `plugins/supergraph/package.json`, `package-lock.json`, and `bump-version.sh` (updating both `d['version']` and `d['packages']['']['version']`).
- Refactor candidates: none
- Mocking: none

Steps:
1. 🔴 RED: Extend `plugins/supergraph/tests/test-plugin-hygiene.mjs` with manifest/packaging/MCP assertions.
   Command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs`
   Expected: FAIL
2. 🟢 GREEN: Update `plugins/supergraph/.mcp.json`, `.dsh-plugin/cordis.patch.yml`, `plugins/supergraph/package.json`, `package-lock.json`, and `bump-version.sh`.
   Command: `node --test plugins/supergraph/tests/test-plugin-hygiene.mjs plugins/supergraph/tests/test-dsh-plugin.mjs plugins/supergraph/tests/test-mobile-bundle-registration.mjs`
   Expected: PASS
3. REFACTOR: none
4. VERIFY:
   - `npm test`
   - `bash -n bump-version.sh`
   - `bash plugins/supergraph/tests/test-codebase-memory-migration.sh --section claude`

Checkpoint:
- Files: plugins/supergraph/.mcp.json .dsh-plugin/cordis.patch.yml plugins/supergraph/package.json package-lock.json bump-version.sh plugins/supergraph/tests/test-plugin-hygiene.mjs
- Commit: fix(packaging): align Claude MCP root paths, DSH bundle, package files, and lockfile version
