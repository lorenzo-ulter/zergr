#!/usr/bin/env bash
# Root-owned privilege-drop wrapper invoked ONLY by factory-foreman via sudoers.
# Runs all untrusted agent/build/test commands strictly as unprivileged factory-agent
# with a clean environment (zero foreman secrets, zero sudo).
set -euo pipefail

AGENT_USER="factory-agent"
AGENT_HOME="/home/${AGENT_USER}"
WORKSPACES_ROOT="/var/lib/zergr-factory/workspaces"
HC_BIN="${AGENT_HOME}/.local/bin/hc"
PROMPTS_DIR="/tmp/zergr-factory-prompts"

validate_id() {
  local id="$1"
  if [[ ! "$id" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ ]]; then
    echo "invalid ticket id: $id" >&2
    exit 2
  fi
}

run_as_agent() {
  local cwd="$1"
  shift
  sudo -u "${AGENT_USER}" -H env -i \
    HOME="${AGENT_HOME}" \
    USER="${AGENT_USER}" \
    LOGNAME="${AGENT_USER}" \
    PATH="${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$cwd" "$@"
}

cmd="${1:-}"
shift || true

case "$cmd" in
  hc)
    cd "${AGENT_HOME}"
    exec sudo -u "${AGENT_USER}" -H env -i \
      HOME="${AGENT_HOME}" \
      USER="${AGENT_USER}" \
      LOGNAME="${AGENT_USER}" \
      PATH="${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin" \
      "${HC_BIN}" "$@"
    ;;

  seed)
    # seed <ticket-id> <bundle-file> <branch> [optional-env-file]
    id="${1:?missing id}"
    bundle="${2:?missing bundle}"
    branch="${3:?missing branch}"
    env_src="${4:-}"
    validate_id "$id"
    if [[ ! "$branch" =~ ^feat/[a-z0-9][a-z0-9._/-]{1,80}$ ]]; then
      echo "refusing non-feat branch: $branch" >&2
      exit 2
    fi
    dir="${WORKSPACES_ROOT}/${id}"
    mkdir -p "${WORKSPACES_ROOT}"
    chmod 0751 "${WORKSPACES_ROOT}"
    # Copy bundle to a temp file readable by agent
    tmp_bundle="/tmp/zergr-bundle-${id}-$$.bundle"
    cp "$bundle" "$tmp_bundle"
    chown "${AGENT_USER}:${AGENT_USER}" "$tmp_bundle"
    chmod 0600 "$tmp_bundle"
    trap 'rm -f "$tmp_bundle"' EXIT

    if [ ! -d "${dir}/.git" ]; then
      rm -rf "$dir"
      mkdir -p "$dir"
      chown "${AGENT_USER}:factory-foreman" "$dir"
      chmod 0750 "$dir"
      run_as_agent "${WORKSPACES_ROOT}" git clone --no-hardlinks --branch "$branch" "$tmp_bundle" "$dir"
      run_as_agent "$dir" git remote remove origin || true
    else
      # Ensure workspace stays on the pinned branch with no remote credentials
      run_as_agent "$dir" git remote remove origin 2>/dev/null || true
    fi

    if [ -n "$env_src" ] && [ -f "$env_src" ]; then
      cp "$env_src" "${dir}/.env"
      chown "${AGENT_USER}:factory-foreman" "${dir}/.env"
      chmod 0640 "${dir}/.env"
    fi
    chmod 0750 "$dir"
    chgrp -R factory-foreman "$dir" 2>/dev/null || true
    echo "$dir"
    ;;

  write-prompt)
    # write-prompt <ticket-id> <role> (reads prompt from stdin, prints file path)
    id="${1:?missing id}"
    role="${2:?missing role}"
    validate_id "$id"
    validate_id "$role"
    mkdir -p "${PROMPTS_DIR}"
    chmod 0755 "${PROMPTS_DIR}"
    pfile="${PROMPTS_DIR}/${id}-${role}-$$.txt"
    cat > "$pfile"
    chown "${AGENT_USER}:${AGENT_USER}" "$pfile"
    chmod 0600 "$pfile"
    echo "$pfile"
    ;;

  rm-prompt)
    pfile="${1:?missing path}"
    case "$pfile" in
      "${PROMPTS_DIR}/"*) rm -f "$pfile" ;;
      *) echo "refusing rm outside ${PROMPTS_DIR}" >&2; exit 2 ;;
    esac
    ;;

  status)
    id="${1:?missing id}"
    validate_id "$id"
    dir="${WORKSPACES_ROOT}/${id}"
    run_as_agent "$dir" git -c core.hooksPath=/dev/null status --porcelain
    ;;

  commit)
    # commit <ticket-id> <message>
    id="${1:?missing id}"
    msg="${2:?missing message}"
    validate_id "$id"
    dir="${WORKSPACES_ROOT}/${id}"
    # Stage tracked + untracked while refusing sensitive/secret files
    run_as_agent "$dir" bash -ceu '
      git -c core.hooksPath=/dev/null add -A
      for pat in ".env" ".env.*" "*.pem" "*.key" "id_rsa*" ".zergr-prompt.txt"; do
        git -c core.hooksPath=/dev/null reset -q -- "$pat" 2>/dev/null || true
      done
      # Keep .env.example if modified
      git -c core.hooksPath=/dev/null add -- ".env.example" 2>/dev/null || true
      if [ -n "$(git -c core.hooksPath=/dev/null diff --cached --name-only)" ]; then
        git -c core.hooksPath=/dev/null \
            -c user.name="Zergr Factory" \
            -c user.email="factory@tugruero.local" \
            commit -m "$1"
      fi
    ' _ "$msg"
    chgrp -R factory-foreman "${dir}/.git" 2>/dev/null || true
    chmod -R g+rX "${dir}/.git" 2>/dev/null || true
    ;;

  export-bundle)
    id="${1:?missing id}"
    out="${2:?missing out path}"
    validate_id "$id"
    case "$out" in
      /tmp/zergr-export-*.bundle) ;;
      *) echo "refusing export outside /tmp/zergr-export-*.bundle" >&2; exit 2 ;;
    esac
    dir="${WORKSPACES_ROOT}/${id}"
    tmp_out="/tmp/zergr-agent-exp-${id}-$$.bundle"
    run_as_agent "$dir" git -c core.hooksPath=/dev/null bundle create "$tmp_out" HEAD
    mv -f "$tmp_out" "$out"
    chown factory-foreman:factory-foreman "$out"
    chmod 0600 "$out"
    ;;

  prune)
    id="${1:?missing id}"
    validate_id "$id"
    rm -rf "${WORKSPACES_ROOT}/${id}"
    ;;

  *)
    echo "usage: zergr-agent-ctl <hc|seed|write-prompt|rm-prompt|status|commit|prune> ..." >&2
    exit 2
    ;;
esac
