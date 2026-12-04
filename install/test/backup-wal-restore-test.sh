#!/usr/bin/env bash
# A backup taken while the app is stopped, on a host without sqlite3, is a plain
# file copy of the database plus its -wal file (install/backup.sh, snapshot_db).
# A fresh Ubuntu 24.04 server has no sqlite3, so that is the path a client's
# server takes. Restore must put the -wal file back: the newest committed
# changes are only in there. No root, no Docker, no network.
#   bash install/test/backup-wal-restore-test.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INST=$HERE/..
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }

# ── a fake install whose database was left the way a stopped app leaves it ────
OK=$WORK/ok
mkdir -p "$OK/state/data" "$OK/state/home" "$OK/secrets" "$WORK/bin"
chmod 700 "$OK/secrets"
sed -e "s#^INSTALL_DIR=.*#INSTALL_DIR=\"$OK\"#" "$INST/client.conf.example" > "$WORK/client.conf"
printf 'OK_BACKUP_PASSWORD=%s\n' "fake-restic-password-for-tests" > "$OK/secrets/stack.env"; chmod 600 "$OK/secrets/stack.env"
DB=$OK/state/data/command-center.db
# One row reaches the database file, the second is committed but still in the
# -wal file. os._exit skips SQLite's close, as a stopped or killed app does, so
# no checkpoint folds the -wal back in.
python3 -I - "$DB" <<'PY'
import os, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript("""CREATE TABLE workspaces(id); CREATE TABLE users(id); CREATE TABLE objectives(id); CREATE TABLE projects(id);
INSERT INTO objectives VALUES(1);""")
c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("INSERT INTO objectives VALUES(2)"); c.commit()
os._exit(0)
PY
# An event-log memory file (obj 902180) left the same way: one row in the file,
# one still in its -wal. It must come back from memory.tar.gz, not data.tar.gz.
MEM=$OK/state/data/memory
mkdir -p "$MEM/people"
python3 -I - "$MEM/alpha.db" <<'PY2'
import os, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript("CREATE TABLE events(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO events(body) VALUES('one');")
c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("INSERT INTO events(body) VALUES('two')"); c.commit()
os._exit(0)
PY2
python3 -I -c 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript("CREATE TABLE events(id INTEGER PRIMARY KEY); INSERT INTO events DEFAULT VALUES;"); c.close()' "$MEM/people/7.db"
memrows() { python3 -I -c 'import sqlite3,sys; print(sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True).execute("SELECT count(*) FROM events").fetchone()[0])' "$1"; }
rows() { python3 -I -c 'import sqlite3,sys; print(sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True).execute("SELECT count(*) FROM objectives").fetchone()[0])' "$1"; }

# ── shims: root without root; the app is stopped, then starts healthy ─────────
cat > "$WORK/bin/id" <<'EOF2'
#!/usr/bin/env bash
if [ "${1:-}" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi
EOF2
cat > "$WORK/bin/docker" <<'EOF2'
#!/usr/bin/env bash
case "${1:-}" in inspect|image) exit 1 ;; *) exit 0 ;; esac
EOF2
cat > "$WORK/bin/curl" <<'EOF2'
#!/usr/bin/env bash
[[ " $* " == *" http://127.0.0.1:3002/api/health "* ]]
EOF2
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH"
# CI runners and most laptops have sqlite3; a fresh Ubuntu 24.04 server does not.
command() { if [ "${1:-}" = -v ] && [ "${2:-}" = sqlite3 ]; then return 1; fi; builtin command "$@"; }
export -f command
BK="$INST/backup.sh"; CONF=$WORK/client.conf

echo "== backup with the app stopped and no sqlite3: a file copy, with the -wal file"
out=$(bash "$BK" run --config "$CONF" --no-offsite 2>&1) && rc=0 || rc=$?
check "backup exits 0" "$rc" 0
check "it was the file-copy path" "$(grep -c 'copied as files' <<<"$out")" 1
dir=$(find "$OK/backups" -mindepth 1 -maxdepth 1 -type d -name 'manual-*' | sort | tail -1)
check "the -wal file is in the backup and not empty" "$([ -s "$dir/command-center.db-wal" ] && echo yes || echo no)" yes
check "memory files are in memory.tar.gz" "$(tar -tzf "$dir/memory.tar.gz" | grep -cE '^\./(alpha\.db|alpha\.db-wal|people/7\.db)$')" 3
check "data.tar.gz leaves memory out" "$(tar -tzf "$dir/data.tar.gz" | grep -c '^\./memory' || true)" 0

echo "== restore: both committed rows are back"
# The data folder is replaced wholesale, so nothing of the old database is left to help.
out=$(bash "$BK" restore "$dir" --config "$CONF" --yes 2>&1) && rc=0 || rc=$?
check "restore exits 0" "$rc" 0
check "rows after the restore" "$(rows "$DB")" 2
check "memory rows after the restore (incl. the one in its -wal)" "$(memrows "$MEM/alpha.db")" 2
check "person memory file after the restore" "$(memrows "$MEM/people/7.db")" 1

echo "== a backup without a -wal file still restores"
# Keep a copy of this backup's own -wal before it is removed below: an older
# backup.sh packed command-center.db-wal/-shm into data.tar.gz instead of
# excluding them, so a folder fetched from that era can still have one baked in
# there even though its top-level sibling file is gone.
cp -p "$dir/command-center.db-wal" "$WORK/stale.db-wal"
rm -f "$dir/command-center.db-wal" "$dir/command-center.db-shm"
out=$(bash "$BK" restore "$dir" --config "$CONF" --yes 2>&1) && rc=0 || rc=$?
check "restore exits 0" "$rc" 0
check "rows after the restore (the database file alone)" "$(rows "$DB")" 1

echo "== a stale -wal baked into data.tar.gz (old-format backup) never survives a restore"
# Same backup folder, still with no sibling command-center.db-wal, but its
# data.tar.gz now carries a stale -wal left over from an older backup.sh that
# did not exclude it. It matches this exact database file (same WAL salts), so
# if it is not cleared before the restored .db is installed, SQLite happily
# replays it — silently resurrecting a row the "without a -wal" case above
# proved gone.
tar_work=$WORK/data-tar-doctor
rm -rf "$tar_work"; mkdir -p "$tar_work"
tar -C "$tar_work" -xzf "$dir/data.tar.gz"
cp -p "$WORK/stale.db-wal" "$tar_work/command-center.db-wal"
tar -C "$tar_work" -czf "$dir/data.tar.gz" .
# The doctored data.tar.gz no longer matches the backup's own MANIFEST checksum
# (restore refuses a mismatch) — refresh just that one line, as a real
# old-format backup's MANIFEST would already agree with its own tarball.
sum=$(sha256sum "$dir/data.tar.gz" | awk '{print $1}')
sed -i "s|^[0-9a-f]\{64\}  data.tar.gz\$|$sum  data.tar.gz|" "$dir/MANIFEST"
# do_restore's pre-restore aside folder is named to the second; without this a
# restore run in the same wall-clock second as the one above reuses that name
# and its `mv` collides with the leftover folder, which is a test-timing
# artifact, not the thing under test here.
sleep 1
out=$(bash "$BK" restore "$dir" --config "$CONF" --yes 2>&1) && rc=0 || rc=$?
check "restore exits 0" "$rc" 0
check "no stale -wal left beside the restored database" "$([ -f "$DB-wal" ] && echo yes || echo no)" no
check "rows after the restore (the stale wal must not be replayed)" "$(rows "$DB")" 1

if [ "$fails" -eq 0 ]; then echo; echo "backup-wal-restore-test: all checks passed"; else echo; echo "backup-wal-restore-test: $fails check(s) failed"; exit 1; fi
