#!/usr/bin/env bash
# Run LearnHarness against a separate data dir with the real keys and settings.
#
#   bash scripts/test-env.sh                    # http://localhost:3006, real keys
#   bash scripts/test-env.sh --port 3007
#   bash scripts/test-env.sh --fresh            # wipe the test data, reseed from real
#   bash scripts/test-env.sh --driver pi        # override the teaching driver
#   bash scripts/test-env.sh --harness tests/fixtures/external-loop/fake-harness.mjs
#                                               # run a generic ACP harness for e2e
#   eval "$(bash scripts/test-env.sh --print-env)"   # exports only, for tests/e2e
#
# LH_DATA_DIR points at a dedicated tree under ~/.config/LearnHarness-test/.
# auth.json and settings.json are COPIED from the real config on first run and
# never overwritten after that, so real provider credentials and model slots
# work while chats, graph ledgers and jobs stay out of the real data dir.
# LH_IGNORE_ENV_KEYS is deliberately NOT set: this is the real environment.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="mcp-loop"
PORT="3006"
DRIVER="external"
HARNESS_SCRIPT=""
FRESH=false
PRINT_ENV=false

usage() {
	sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
	case "$1" in
	--name)
		[ $# -ge 2 ] || { echo "error: --name needs a value" >&2; exit 1; }
		NAME="$2"
		shift 2
		;;
	--port)
		[ $# -ge 2 ] || { echo "error: --port needs a value" >&2; exit 1; }
		PORT="$2"
		shift 2
		;;
	--port=*)
		PORT="${1#--port=}"
		shift
		;;
	--driver)
		[ $# -ge 2 ] || { echo "error: --driver needs a value" >&2; exit 1; }
		DRIVER="$2"
		shift 2
		;;
	--harness)
		[ $# -ge 2 ] || { echo "error: --harness needs a script path" >&2; exit 1; }
		HARNESS_SCRIPT="$2"
		shift 2
		;;
	--fresh)
		FRESH=true
		shift
		;;
	--print-env)
		PRINT_ENV=true
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "error: unknown flag: $1" >&2
		usage >&2
		exit 1
		;;
	esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
	echo "error: --port must be a number, got \"$PORT\"" >&2
	exit 1
fi
case "$PORT" in
3000 | 3001 | 3002 | 3003 | 3004 | 3005)
	echo "error: port $PORT is a standing assignment (3000 master, 3001 UI, 3002 graph, 3003 teacher, 3004 platform, 3005 fresh-user)" >&2
	exit 1
	;;
esac
[[ "$NAME" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo "error: --name allows letters, digits, _ and -" >&2; exit 1; }
case "$DRIVER" in
external | pi) ;;
*) echo "error: --driver must be external or pi, got \"$DRIVER\"" >&2; exit 1 ;;
esac

REAL_CONFIG="${HOME}/.config/LearnHarness"
TEST_ROOT="${HOME}/.config/LearnHarness-test/${NAME}"
DATA_DIR="${TEST_ROOT}/data"
AUTH_FILE="${TEST_ROOT}/auth.json"

if [ "$FRESH" = true ]; then
	rm -rf "$TEST_ROOT"
fi
mkdir -p "$DATA_DIR"

seed() {
	local src="$1" dst="$2"
	if [ ! -e "$dst" ] && [ -f "$src" ]; then
		cp "$src" "$dst"
		chmod 600 "$dst"
	fi
}

seed "${REAL_CONFIG}/auth.json" "$AUTH_FILE"
seed "${REAL_CONFIG}/data/settings.json" "${DATA_DIR}/settings.json"

export LH_DATA_DIR="$DATA_DIR"
export LH_AUTH_FILE="$AUTH_FILE"
export LH_TEACH_DRIVER="$DRIVER"
export PORT

# A worktree can share dependencies with a sibling checkout through a symlink.
# Turbopack needs the common ancestor as its root for that layout.
if [ -L "$ROOT/node_modules" ]; then
	LH_TURBOPACK_ROOT="$(dirname "$(dirname "$(readlink -f "$ROOT/node_modules")")")"
	export LH_TURBOPACK_ROOT
fi

HARNESS_LOG=""
if [ -n "$HARNESS_SCRIPT" ]; then
	[ -f "$HARNESS_SCRIPT" ] || { echo "error: harness script not found: $HARNESS_SCRIPT" >&2; exit 1; }
	HARNESS_SCRIPT="$(cd "$(dirname "$HARNESS_SCRIPT")" && pwd)/$(basename "$HARNESS_SCRIPT")"
	HARNESS_LOG="$TEST_ROOT/harness.ndjson"
	export LH_TEACH_HARNESS=generic
	export LH_TEACH_HARNESS_COMMAND="${NODE_BIN:-node}"
	export LH_TEACH_HARNESS_ARGS="$HARNESS_SCRIPT"
	export LH_TEACH_HARNESS_INSTRUCTION_CHANNEL=promptText
	export LH_FAKE_HARNESS_LOG="$HARNESS_LOG"
	export LH_TEACH_HARNESS_ENV="LH_FAKE_HARNESS_LOG=$HARNESS_LOG"
fi

if [ "$PRINT_ENV" = true ]; then
	printf 'export LH_DATA_DIR=%q\n' "$LH_DATA_DIR"
	printf 'export LH_AUTH_FILE=%q\n' "$LH_AUTH_FILE"
	printf 'export LH_TEACH_DRIVER=%q\n' "$LH_TEACH_DRIVER"
	printf 'export PORT=%q\n' "$PORT"
	if [ -n "${LH_TURBOPACK_ROOT:-}" ]; then
		printf 'export LH_TURBOPACK_ROOT=%q\n' "$LH_TURBOPACK_ROOT"
	fi
	if [ -n "$HARNESS_SCRIPT" ]; then
		printf 'export LH_TEACH_HARNESS=%q\n' "$LH_TEACH_HARNESS"
		printf 'export LH_TEACH_HARNESS_COMMAND=%q\n' "$LH_TEACH_HARNESS_COMMAND"
		printf 'export LH_TEACH_HARNESS_ARGS=%q\n' "$LH_TEACH_HARNESS_ARGS"
		printf 'export LH_TEACH_HARNESS_INSTRUCTION_CHANNEL=%q\n' "$LH_TEACH_HARNESS_INSTRUCTION_CHANNEL"
		printf 'export LH_FAKE_HARNESS_LOG=%q\n' "$LH_FAKE_HARNESS_LOG"
		printf 'export LH_TEACH_HARNESS_ENV=%q\n' "$LH_TEACH_HARNESS_ENV"
	fi
	exit 0
fi

echo "── isolated test instance ───────────────────────────────"
echo "  URL       : http://localhost:$PORT"
echo "  data dir  : $DATA_DIR"
echo "  auth      : $AUTH_FILE (copied from real config)"
echo "  settings  : $([ -f "$DATA_DIR/settings.json" ] && echo 'copied from real config' || echo 'missing - set model slots in the UI')"
echo "  driver    : $LH_TEACH_DRIVER"
echo "  keys      : real environment (LH_IGNORE_ENV_KEYS not set)"
echo "  harness   : $([ -n "$HARNESS_SCRIPT" ] && echo "$HARNESS_SCRIPT" || echo 'none; set LH_TEACH_HARNESS_* before a driving turn')"
echo "─────────────────────────────────────────────────────────"

cd "$ROOT"
exec npm run dev
