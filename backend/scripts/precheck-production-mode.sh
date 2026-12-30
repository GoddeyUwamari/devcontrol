#!/usr/bin/env bash
# READ-ONLY. Run on the server BEFORE merging the production-mode check: from
# then on a deploy fails, and rolls back, unless the API runs in production mode.
# This tests that NODE_ENV is production, and the three settings the API refuses
# to start without in that mode (src/config/validateEnv.ts), against what the
# next start will see: backend/.env, with the running process's own variables
# winning, as dotenv does it.
#
# Prints PASS or FAIL and a fixed name per check, never a value, a length or an
# error's text. Writes nothing, restarts nothing. Exit 0 only if all pass.
#
# Files are only touched as ubuntu: /home/ubuntu may be closed to the login user.
set -u
APP_DIR=/home/ubuntu/devcontrol/backend
PROC_DIR=/proc
export PATH="$PATH:/snap/bin:/usr/local/bin:/usr/bin"

cd /
sudo -H -u ubuntu bash -c 'cd "$1"' _ "$APP_DIR" 2>/dev/null || { echo 'FAIL  backend folder found'; exit 1; }
APP_PID=$(sudo -H -u ubuntu --preserve-env=PATH pm2 pid devcontrol-api 2>/dev/null | grep -E '^[1-9][0-9]*$')
case "$APP_PID" in
  '' | *[!0-9]*) echo 'FAIL  exactly one running devcontrol-api process'; exit 1 ;;
esac

sudo -H -u ubuntu env PATH="$PATH" ENVIRON_FILE="$PROC_DIR/$APP_PID/environ" bash -c 'cd "$1" && exec node -' _ "$APP_DIR" <<'NODE'
let failed = false;
const show = (ok, name) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed = true;
};
try {
  const fs = require('fs');
  const fromFile = require('dotenv').parse(fs.readFileSync('.env'));
  const fromProcess = Object.fromEntries(
    fs.readFileSync(process.env.ENVIRON_FILE, 'utf8').split('\0').filter((entry) => entry.includes('='))
      .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
  );
  const env = { ...fromFile, ...fromProcess };
  show(env.NODE_ENV === 'production', 'NODE_ENV is production');
  show((env.FRONTEND_URL || '').startsWith('https://'), 'FRONTEND_URL is set and uses https');
  show(!!env.JWT_SECRET && env.JWT_SECRET !== 'dev-jwt-secret-key-please-change-in-production-min-32-chars-long', 'JWT_SECRET is set and is not the public default');
  show(/^\d{12}$/.test((env.AWS_ACCOUNT_ID || '').trim()), 'AWS_ACCOUNT_ID is a valid account ID');
} catch {
  show(false, 'settings could be read');
}
process.exitCode = failed ? 1 : 0;
NODE
