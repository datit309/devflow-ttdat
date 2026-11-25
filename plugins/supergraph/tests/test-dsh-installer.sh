#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

test_dry_run() {
  local dry_home="$TMP/dry_home"
  local stub_bin="$TMP/stub_bin"
  mkdir -p "$dry_home" "$stub_bin"
  cat > "$stub_bin/launchctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "$stub_bin/launchctl"

  local output
  output="$(HOME="$dry_home" PATH="$stub_bin:$PATH" "$ROOT/install.sh" --platform dsh --dry-run)"
  case "$output" in
    *"[DRY RUN]"*"mcp-codebase-memory"*) ;;
    *) fail 'dry run output missing expected markers' ;;
  esac
  if [ -n "$(find "$dry_home" -mindepth 1 -print -quit)" ]; then
    fail "dry run mutated HOME: $(find "$dry_home" -mindepth 1)"
  fi
  printf 'PASS: dsh installer dry-run contract\n'
}

test_real_install_and_idempotency() {
  local mock_home="$TMP/real_home"
  local mock_dsh="$TMP/dsh_home"
  local mock_agents="$TMP/agents_home"
  mkdir -p "$mock_home" "$mock_dsh" "$mock_agents"

  # Real install (opt out of Chrome extension side effects in isolated test)
  HOME="$mock_home" SUPERGRAPH_SKIP_EXTENSION=1 DSH_HOME="$mock_dsh" DSH_AGENTS_HOME="$mock_agents" "$ROOT/install.sh" --platform dsh >/dev/null

  # Verify skills linked in both DSH_HOME/skills and DSH_AGENTS_HOME/skills
  test -L "$mock_dsh/skills/scan" || fail 'scan skill symlink missing in DSH_HOME'
  test -L "$mock_agents/skills/scan" || fail 'scan skill symlink missing in DSH_AGENTS_HOME'
  test -f "$mock_dsh/skills/scan/SKILL.md" || fail 'scan/SKILL.md not accessible via symlink'

  # Verify cordis.patch.yml created and contains MCP config
  test -f "$mock_dsh/cordis.patch.yml" || fail 'cordis.patch.yml not created'
  grep -Fq 'mcp-codebase-memory' "$mock_dsh/cordis.patch.yml" || fail 'cordis.patch.yml missing mcp-codebase-memory'
  grep -Fq 'mcp-serena' "$mock_dsh/cordis.patch.yml" || fail 'cordis.patch.yml missing mcp-serena'

  # Verify AGENTS.md copied
  test -f "$mock_dsh/AGENTS.md" || fail 'DSH_HOME/AGENTS.md not created'

  # Add a stale link to verify cleanup
  ln -s "$ROOT/skills/scan" "$mock_dsh/skills/stale-skill"
  test -L "$mock_dsh/skills/stale-skill" || fail 'setup stale link failed'

  # Run second time for idempotency check
  HOME="$mock_home" SUPERGRAPH_SKIP_EXTENSION=1 DSH_HOME="$mock_dsh" DSH_AGENTS_HOME="$mock_agents" "$ROOT/install.sh" --platform dsh >/dev/null

  # Verify stale link removed
  test ! -e "$mock_dsh/skills/stale-skill" || fail 'stale skill link was not cleaned up'

  # Verify no duplicate entries in cordis.patch.yml
  local occurrences
  occurrences="$(grep -c 'mcp-codebase-memory' "$mock_dsh/cordis.patch.yml" || true)"
  test "$occurrences" -eq 1 || fail "cordis.patch.yml duplicated entries (found $occurrences)"

  # Verify SUPERGRAPH_SKIP_EXTENSION=1 left mock_home untouched
  if [ -n "$(find "$mock_home" -mindepth 1 -print -quit)" ]; then
    fail "SUPERGRAPH_SKIP_EXTENSION=1 unexpectedly wrote to HOME: $(find "$mock_home" -mindepth 1)"
  fi

  printf 'PASS: dsh installer real execution and idempotency\n'
}

test_dry_run
test_real_install_and_idempotency
