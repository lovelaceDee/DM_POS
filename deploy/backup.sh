#!/usr/bin/env bash
# Takes a backup of the whole database. Run it every night (see DEPLOY-GUIDE.md).
#   BACKUP_DIR     where backups go (default ./backups)
#   BACKUP_KEEP    how many to keep on this machine (default 14)
#   RCLONE_REMOTE  optional offsite copy, e.g. r2crypt:pos-backups  (needs rclone, set up once)
# Exit codes: 0 all good, 1 backup failed, 3 backup saved locally but the offsite copy failed.
. "$(dirname "$0")/lib.sh"
KEEP="${BACKUP_KEEP:-14}"
stamp="$(date +%Y%m%d-%H%M%S)-$$"
final="$BACKUP_DIR/pos-$stamp.dump"
part="$BACKUP_DIR/.pos-$stamp.partial"
trap 'rm -f "$part"' EXIT

log "Backing up to $final"
db_dump > "$part" || die "pg_dump failed. Nothing was saved."
[ -s "$part" ] || die "The backup came out empty. Nothing was saved."
dump_list < "$part" || die "The backup file cannot be read back. Nothing was saved."
mv "$part" "$final"
printf '%s  %s\n' "$(sha256_of "$final")" "$(basename "$final")" > "$final.sha256"
date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUP_DIR/LAST_OK"
log "Backup saved ($(wc -c < "$final" | tr -d ' ') bytes)."

# Keep the newest $KEEP on this machine.
ls -1t "$BACKUP_DIR"/pos-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do
  rm -f "$old" "$old.sha256"; log "Removed old backup $(basename "$old")"
done

if [ -n "${RCLONE_REMOTE:-}" ]; then
  if ! command -v rclone >/dev/null 2>&1; then log "ERROR: RCLONE_REMOTE is set but rclone is not installed." >&2; exit 3; fi
  if rclone copy "$final" "$RCLONE_REMOTE" && rclone copy "$final.sha256" "$RCLONE_REMOTE"; then
    date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUP_DIR/LAST_OFFSITE_OK"; log "Offsite copy done."
  else
    log "ERROR: the offsite copy failed. The backup is safe on this machine." >&2; exit 3
  fi
fi
