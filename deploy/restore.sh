#!/usr/bin/env bash
# EMERGENCY: replaces the live database with a backup. Everything sold since that backup is lost.
#   deploy/restore.sh path/to/pos-....dump
# It first saves a copy of the current database (pre-restore-*.dump), then asks you to type RESTORE.
#   POS_RESTORE_TARGET   restore into a different database name instead of the live one (used for testing)
#   RESTORE_YES=1        skip the question (testing only)
. "$(dirname "$0")/lib.sh"
file="${1:-}"
[ -n "$file" ] || die "Usage: deploy/restore.sh path/to/backup.dump"
target="${POS_RESTORE_TARGET:-$LIVE_DB}"
verify_checksum "$file" || die "The backup file does not match its checksum (it is damaged). Nothing was changed."
dump_list < "$file" || die "The backup file cannot be read. Nothing was changed."

if [ "$target" = "$LIVE_DB" ]; then
  if [ "${RESTORE_YES:-}" != 1 ]; then
    printf 'This REPLACES the live database "%s" with %s.\nSales since that backup will be lost. Type RESTORE to continue: ' "$target" "$file"
    read -r answer; [ "$answer" = RESTORE ] || die "Cancelled. Nothing was changed."
  fi
  safety="$BACKUP_DIR/pre-restore-$(date +%Y%m%d-%H%M%S).dump"
  if db_dump > "$safety" 2>/dev/null && [ -s "$safety" ]; then log "Saved the current database to $safety"; else rm -f "$safety"; log "Note: the current database could not be saved first (it may be damaged)."; fi
  if [ "$MODE" = docker ]; then docker compose stop app >/dev/null 2>&1 || true; fi
fi

psql_admin -c "DROP DATABASE IF EXISTS $target WITH (FORCE)" || die "Could not remove the old database."
psql_admin -c "CREATE DATABASE $target" || die "Could not create the new database."
restore_into "$target" < "$file" || die "The restore failed part-way. The database '$target' is incomplete. Your pre-restore copy is in $BACKUP_DIR."
log "Restored $file into $target."
if [ "$target" = "$LIVE_DB" ] && [ "$MODE" = docker ]; then
  if docker compose start app 2>/dev/null; then log "The POS is starting again."; else log "Now start the POS with:  docker compose up -d"; fi
fi
exit 0
