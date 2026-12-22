#!/usr/bin/env bash
# Proves a backup really works: restores it into a scratch database, runs sanity checks, deletes the scratch database.
# It never touches the live database. Run it weekly, and after every change to how backups are made.
#   deploy/restore-check.sh                 checks the newest backup
#   deploy/restore-check.sh path/to/file    checks that file
. "$(dirname "$0")/lib.sh"
file="${1:-$(latest_backup)}"
[ -n "$file" ] || die "No backups found in $BACKUP_DIR"
scratch="pos_restore_check"
log "Checking $file"
verify_checksum "$file" || { log "FAIL: the file does not match its checksum (it is damaged)." >&2; exit 1; }

cleanup() { psql_admin -c "DROP DATABASE IF EXISTS $scratch WITH (FORCE)" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
psql_admin -c "CREATE DATABASE $scratch" || die "Could not create the scratch database."
restore_into "$scratch" < "$file" || { log "FAIL: the backup could not be restored." >&2; exit 1; }

fail=0
missing="$(psql_db "$scratch" -At -c "SELECT string_agg(t, ', ') FROM unnest(ARRAY['tenants','users','products','terminals','sales','sale_items','payments','stock_movements','audit_log','refunds','day_closes']) t WHERE to_regclass('public.'||t) IS NULL")"
[ -z "$missing" ] || { log "FAIL: tables missing after restore: $missing" >&2; fail=1; }

if [ "$fail" = 0 ]; then
  # Invoice numbers must be gapless per terminal: number of sales = highest invoice number = the terminal's counter.
  bad="$(psql_db "$scratch" -At -c "SELECT string_agg(t.name || ' (sales ' || x.n || ', highest no. ' || x.mx || ', counter ' || t.last_invoice_no || ')', '; ') FROM terminals t JOIN (SELECT terminal_id, count(*) n, max(invoice_no) mx FROM sales GROUP BY terminal_id) x ON x.terminal_id = t.id WHERE x.n <> t.last_invoice_no OR x.mx <> t.last_invoice_no")"
  [ -z "$bad" ] || { log "FAIL: invoice numbers do not add up: $bad" >&2; fail=1; }
  triggers="$(psql_db "$scratch" -At -c "SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgfoid = 'forbid_change'::regproc")"
  [ "${triggers:-0}" -gt 0 ] || { log "FAIL: the protections that stop sales records being edited are missing." >&2; fail=1; }
fi

if [ "$fail" = 0 ]; then
  psql_db "$scratch" -At -F ': ' -c "SELECT 'stores', count(*) FROM tenants UNION ALL SELECT 'staff', count(*) FROM users UNION ALL SELECT 'products', count(*) FROM products UNION ALL SELECT 'sales', count(*) FROM sales UNION ALL SELECT 'refunds', count(*) FROM refunds UNION ALL SELECT 'day closes', count(*) FROM day_closes" | while read -r line; do log "  $line"; done
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUP_DIR/LAST_RESTORE_CHECK_OK"
  log "PASS: the backup restores and the checks pass."
else
  exit 1
fi
