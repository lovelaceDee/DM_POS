# Shared helpers for the backup and restore scripts. Not run directly.
#
# Two ways to reach the database:
#   POS_DB_MODE=docker (default)  the "db" container of this install (docker compose exec ... db)
#   POS_DB_MODE=local             a Postgres on this machine, using POS_DB_URL and POS_ADMIN_URL
#                                 (admin URL = same server, database "postgres"). Used by the tests.
set -eu
cd "$(dirname "$0")/.."
BACKUP_DIR="${BACKUP_DIR:-./backups}"
MODE="${POS_DB_MODE:-docker}"
mkdir -p "$BACKUP_DIR"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# Name of the live database (local mode: the last part of POS_DB_URL).
if [ "$MODE" = local ]; then
  : "${POS_DB_URL:?POS_DB_URL is required in local mode}" "${POS_ADMIN_URL:?POS_ADMIN_URL is required in local mode}"
  LIVE_DB="${POS_DB_URL##*/}"
else
  LIVE_DB=pos
fi

db_dump()      { if [ "$MODE" = local ]; then pg_dump -Fc --no-owner "$POS_DB_URL"; else docker compose exec -T db pg_dump -U pos -Fc --no-owner pos; fi; }
dump_list()    { if [ "$MODE" = local ]; then pg_restore --list >/dev/null; else docker compose exec -T db pg_restore --list >/dev/null; fi; }   # reads a dump on stdin
psql_admin()   { if [ "$MODE" = local ]; then psql -X -q -v ON_ERROR_STOP=1 "$POS_ADMIN_URL" "$@"; else docker compose exec -T db psql -X -q -U pos -d postgres -v ON_ERROR_STOP=1 "$@"; fi; }
psql_db()      { if [ "$MODE" = local ]; then psql -X -q -v ON_ERROR_STOP=1 "${POS_ADMIN_URL%/*}/$1" "${@:2}"; else docker compose exec -T db psql -X -q -U pos -d "$1" -v ON_ERROR_STOP=1 "${@:2}"; fi; }
restore_into() { if [ "$MODE" = local ]; then pg_restore --no-owner --exit-on-error -d "${POS_ADMIN_URL%/*}/$1"; else docker compose exec -T db pg_restore --no-owner --exit-on-error -U pos -d "$1"; fi; }  # reads a dump on stdin

latest_backup() { ls -1t "$BACKUP_DIR"/pos-*.dump 2>/dev/null | head -n 1; }

# Checks a dump file against its .sha256 file. Returns non-zero if it does not match.
verify_checksum() {
  [ -f "$1" ] || die "No such file: $1"
  [ -f "$1.sha256" ] || { log "No checksum file for $1 (skipping checksum)"; return 0; }
  [ "$(sha256_of "$1")" = "$(cut -d' ' -f1 < "$1.sha256")" ]
}
