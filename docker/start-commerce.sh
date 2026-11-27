#!/bin/sh
set -eu

node /app/scripts/hl.cjs --built db:migrate
node /app/scripts/hl.cjs --built seed
exec node /app/scripts/hl.cjs --built start
