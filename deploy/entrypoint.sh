#!/bin/sh
# Runs inside the app container: bring the database up to date, then start the POS.
set -e
node --import tsx scripts/migrate.ts
exec node --import tsx src/server.ts
