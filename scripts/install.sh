#!/usr/bin/env bash
set -euo pipefail

PKG="hmoc-steward-acp"
INSTALL_DIR=""
REPO="https://github.com/shynlee04/hmoc-steward-acp.git"
REPO_EXPLICIT=0
BRANCH="main"
PROJECT_MODE=0
PROJECT_DIR=""
CONFIGURE=0
CHECK_ONLY=0
FORCE=0

usage() {
  cat <<'EOF'
Install and build hmoc-steward-acp from GitHub, then wire it into OpenCode V2.

Usage:
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- [options]

Options:
  --dir <path>       Install/checkout directory (default: ${XDG_DATA_HOME:-$HOME/.local/share}/hmoc-steward-acp)
  --project [dir]    Wire project-scoped opencode.json instead of global config (default: current directory)
  --configure        Run interactive guided configuration after building (requires a TTY)
  --check            Build and run read-only prerequisite/Harness detection without modifying opencode.json
  --force            Forward --force to the installer when no active Harness CLI is detected
  --repo <url>       Git repository URL or local path (default: https://github.com/shynlee04/hmoc-steward-acp.git)
  --branch <name>    Git branch or ref to install (default: main)
  -h, --help         Show this help text and exit
EOF
}

die() {
  printf '[%s] error: %s\n' "$PKG" "$1" >&2
  shift
  for line in "$@"; do
    printf '%s\n' "$line" >&2
  done
  exit 1
}

require_value() {
  local flag="$1"
  if [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
    printf '[%s] error: %s requires a value.\n' "$PKG" "$flag" >&2
    exit 3
  fi
}

is_truthy_ci() {
  local raw="${CI:-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  [ -n "$raw" ] || return 1
  local lower
  lower="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  [ "$lower" != "0" ] && [ "$lower" != "false" ]
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dir)
      require_value "$@"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --project)
      PROJECT_MODE=1
      if [ "$#" -ge 2 ] && [ -n "$2" ] && [[ "$2" != -* ]]; then
        PROJECT_DIR="$2"
        shift 2
      else
        PROJECT_DIR="$PWD"
        shift
      fi
      ;;
    --configure)
      CONFIGURE=1
      shift
      ;;
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --repo)
      require_value "$@"
      REPO="$2"
      REPO_EXPLICIT=1
      shift 2
      ;;
    --branch)
      require_value "$@"
      BRANCH="$2"
      shift 2
      ;;
    *)
      printf '[%s] error: unknown option: %s\n' "$PKG" "$1" >&2
      usage >&2
      exit 3
      ;;
  esac
done

if [ "$CONFIGURE" -eq 1 ] && [ "$CHECK_ONLY" -eq 1 ]; then
  printf '[%s] error: --configure and --check are mutually exclusive.\n' "$PKG" >&2
  exit 3
fi

if [ -z "$INSTALL_DIR" ]; then
  if [ -n "${XDG_DATA_HOME:-}" ]; then
    INSTALL_DIR="$XDG_DATA_HOME/hmoc-steward-acp"
  elif [ -n "${HOME:-}" ]; then
    INSTALL_DIR="$HOME/.local/share/hmoc-steward-acp"
  else
    die "HOME or XDG_DATA_HOME must be set (or pass --dir <path>)."
  fi
fi

for val in "$INSTALL_DIR" "$REPO" "$BRANCH"; do
  if [[ "$val" == -* ]]; then
    printf '[%s] error: value must not start with "-": %s\n' "$PKG" "$val" >&2
    exit 3
  fi
done

case "$INSTALL_DIR" in
  "~")
    [ -n "${HOME:-}" ] || die "HOME must be set when --dir starts with '~'." "opencode.json was not modified."
    INSTALL_DIR="$HOME"
    ;;
  "~/"*)
    [ -n "${HOME:-}" ] || die "HOME must be set when --dir starts with '~'." "opencode.json was not modified."
    INSTALL_DIR="${HOME%/}${INSTALL_DIR#?}"
    ;;
esac

case "$INSTALL_DIR" in
  /*) ;;
  *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;;
esac

if [ -n "$PROJECT_DIR" ]; then
  case "$PROJECT_DIR" in
    "~")
      [ -n "${HOME:-}" ] || die "HOME must be set when --project starts with '~'." "opencode.json was not modified."
      PROJECT_DIR="$HOME"
      ;;
    "~/"*)
      [ -n "${HOME:-}" ] || die "HOME must be set when --project starts with '~'." "opencode.json was not modified."
      PROJECT_DIR="${HOME%/}${PROJECT_DIR#?}"
      ;;
  esac
fi

missing_tools=()
for tool in git bun node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    missing_tools+=("$tool")
  fi
done
if [ "${#missing_tools[@]}" -gt 0 ]; then
  die "missing required prerequisite(s): ${missing_tools[*]}" \
    "Install git, bun (https://bun.sh), and Node.js >= 20 (https://nodejs.org), then re-run." \
    "No changes were made to opencode.json."
fi

if [ -e "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  if [ ! -d "$INSTALL_DIR" ] || [ ! -e "$INSTALL_DIR/.git" ] || ! git -C "$INSTALL_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    die "existing path is not a git repository: $INSTALL_DIR" \
      "Refusing to overwrite or delete user files. Pick another path with --dir <path>. opencode.json was not modified."
  fi
  status_out="$(git -C "$INSTALL_DIR" status --porcelain 2>/dev/null || printf '__STATUS_ERROR__')"
  if [ "$status_out" = "__STATUS_ERROR__" ] || [ -n "$status_out" ]; then
    die "existing checkout has a dirty working tree: $INSTALL_DIR" \
      "Commit, stash, or clean your local changes (or pass a fresh --dir <path>). opencode.json was not modified."
  fi
  fetch_target="origin"
  if [ "$REPO_EXPLICIT" -eq 1 ]; then
    origin_url="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
    if [ "$origin_url" != "$REPO" ]; then
      fetch_target="$REPO"
    fi
  fi
  printf '[%s] updating existing checkout in %s...\n' "$PKG" "$INSTALL_DIR"
  if ! git -C "$INSTALL_DIR" fetch --depth 1 -- "$fetch_target" "$BRANCH"; then
    die "failed to fetch branch '$BRANCH' from '$fetch_target'." \
      "Stopped without rewiring: opencode.json was not modified."
  fi
  if ! git -C "$INSTALL_DIR" checkout -B "$BRANCH" FETCH_HEAD; then
    die "failed to check out branch '$BRANCH' in $INSTALL_DIR." \
      "Stopped without rewiring: opencode.json was not modified."
  fi
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  printf '[%s] cloning %s (%s) into %s...\n' "$PKG" "$REPO" "$BRANCH" "$INSTALL_DIR"
  if ! git clone --depth 1 --branch "$BRANCH" -- "$REPO" "$INSTALL_DIR"; then
    die "git clone failed for $REPO ($BRANCH)." \
      "Stopped without rewiring: opencode.json was not modified."
  fi
fi

INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"

printf '[%s] installing dependencies and building TUI bundle...\n' "$PKG"
if ! (cd "$INSTALL_DIR" && bun install --frozen-lockfile && bun scripts/build-npm.ts); then
  die "dependency install or build failed in $INSTALL_DIR." \
    "Stopped without rewiring: opencode.json was not modified."
fi

if [ ! -f "$INSTALL_DIR/dist/tui.js" ]; then
  die "build completed without producing $INSTALL_DIR/dist/tui.js." \
    "Stopped without rewiring: opencode.json was not modified."
fi

INSTALLER_BIN="$INSTALL_DIR/bin/hmoc-steward-acp.mjs"
if [ ! -f "$INSTALLER_BIN" ]; then
  die "installer entry missing at $INSTALLER_BIN." \
    "Stopped without rewiring: opencode.json was not modified."
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  args=("--check")
  if [ "$PROJECT_MODE" -eq 1 ]; then
    args+=("--project" "$PROJECT_DIR")
  fi
  if [ "$FORCE" -eq 1 ]; then
    args+=("--force")
  fi
  exec node "$INSTALLER_BIN" "${args[@]}"
fi

args=("--spec" "$INSTALL_DIR")
if [ "$PROJECT_MODE" -eq 1 ]; then
  args+=("--project" "$PROJECT_DIR")
fi
if [ "$FORCE" -eq 1 ]; then
  args+=("--force")
fi
if [ "$CONFIGURE" -eq 1 ]; then
  args+=("--configure")
  hint="node \"$INSTALLER_BIN\" --spec \"$INSTALL_DIR\""
  if [ "$PROJECT_MODE" -eq 1 ]; then
    hint="$hint --project \"$PROJECT_DIR\""
  fi
  if [ "$FORCE" -eq 1 ]; then
    hint="$hint --force"
  fi
  hint="$hint --configure"
  if is_truthy_ci || [ ! -t 1 ]; then
    printf '[%s] --configure requires an interactive terminal (non-TTY or CI detected).\n' "$PKG" >&2
    printf 'Run in an interactive terminal:\n  %s\n' "$hint" >&2
    exit 3
  fi
  if [ ! -t 0 ]; then
    if [ -r /dev/tty ] && [ -w /dev/tty ] && (exec 3<>/dev/tty) 2>/dev/null; then
      exec node "$INSTALLER_BIN" "${args[@]}" < /dev/tty
    fi
    printf '[%s] --configure requires an interactive terminal (non-TTY or CI detected).\n' "$PKG" >&2
    printf 'Run in an interactive terminal:\n  %s\n' "$hint" >&2
    exit 3
  fi
fi

exec node "$INSTALLER_BIN" "${args[@]}"
