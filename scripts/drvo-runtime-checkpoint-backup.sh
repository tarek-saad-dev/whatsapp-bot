#!/usr/bin/env bash
# Operator-only, immutable offline checkpoint, never a live auth directory.
set -Eeuo pipefail
umask 077
step=configuration
work=
trap 'rc=$?; if [[ -n "$work" ]]; then rm -f -- "$work/list"; rmdir -- "$work" || true; fi; if ((rc)); then printf "BLOCKED: runtime recovery backup failed at %s\n" "$step" >&2; fi' EXIT
fail(){ printf 'BLOCKED: %s\n' "$1" >&2; exit 1; }
for c in node restic jq tar sort sha256sum awk findmnt stat flock realpath mktemp; do command -v "$c" >/dev/null || fail "missing required tool"; done
: "${DRVO_RUNTIME_CHECKPOINT:?required}" "${DRVO_RUNTIME_LIVE_V6:?required}" "${DRVO_RUNTIME_LIVE_V7:?required}" "${DRVO_RUNTIME_BACKUP_WORK:?required}" "${DRVO_RUNTIME_CHECKPOINT_APPROVED:?required}" "${RESTIC_REPOSITORY:?required}" "${RESTIC_PASSWORD_FILE:?required}"
[[ "$DRVO_RUNTIME_CHECKPOINT_APPROVED" == 1 ]] || fail "coordinated checkpoint approval required"
source="$DRVO_RUNTIME_CHECKPOINT"
base="$DRVO_RUNTIME_BACKUP_WORK"
for p in "$source" "$base" "$DRVO_RUNTIME_LIVE_V6" "$DRVO_RUNTIME_LIVE_V7"; do
  [[ "$p" == /* && "$p" != / && -d "$p" && ! -L "$p" && "$(realpath -e -- "$p")" == "$p" ]] || fail "canonical distinct roots required"
done
disjoint(){
  [[ "$1" != "$2" && "$1" != "$2/"* && "$2" != "$1/"* && "$(stat -c %d:%i -- "$1")" != "$(stat -c %d:%i -- "$2")" ]]
}
for p in "$DRVO_RUNTIME_LIVE_V6" "$DRVO_RUNTIME_LIVE_V7" "$base"; do disjoint "$source" "$p" || fail "checkpoint overlaps live or work root"; done
for p in "$DRVO_RUNTIME_LIVE_V6" "$DRVO_RUNTIME_LIVE_V7"; do disjoint "$base" "$p" || fail "work overlaps live root"; done
for p in "$source" "$source/v6" "$source/v7" "$source/registry.json"; do
  opts="$(findmnt -n -o OPTIONS -T "$p")"
  [[ ",$opts," == *,ro,* ]] || fail "read-only checkpoint required"
done
# Reject submounts: mount aliases could otherwise bypass the checkpoint boundary.
# Snapshot must be its own mount, not a writable or read-only live bind alias.
mount="$(findmnt -n -o TARGET -T "$source")"
[[ "$mount" == "$source" ]] || fail "dedicated checkpoint mount required"
[[ "$(findmnt -R -n -o TARGET "$source" | wc -l)" == 1 ]] || fail "nested mounts unsupported"
for p in "$DRVO_RUNTIME_LIVE_V6" "$DRVO_RUNTIME_LIVE_V7"; do
  [[ "$(stat -c %d -- "$source")" != "$(stat -c %d -- "$p")" ]] || fail "checkpoint must be a distinct filesystem"
done
[[ -O "$base" && "$(stat -c %a -- "$base")" == 700 ]] || fail "private work root required"
[[ -f "$RESTIC_PASSWORD_FILE" && ! -L "$RESTIC_PASSWORD_FILE" && -O "$RESTIC_PASSWORD_FILE" && "$(stat -c %a -- "$RESTIC_PASSWORD_FILE")" == 600 ]] || fail "private restic password file required"
case "$RESTIC_REPOSITORY" in s3:*|sftp:*|b2:*|azure:*|gs:*) ;; *) fail "approved dedicated encrypted offsite repository required";; esac
[[ "${DRVO_RUNTIME_REPOSITORY_APPROVED:-}" == 1 ]] || fail "separate credential recovery repository approval required"
helper="$(dirname -- "$0")/runtime-recovery-inventory.js"
[[ -f "$helper" && ! -L "$helper" ]] || fail "inventory helper unavailable"
remote(){ ( unset SQLCMDPASSWORD DB_PASSWORD DRVOWA_RUNTIME_TOKEN; restic --no-cache "$@"; ); }
exec 9<"$base"
flock -n 9 || fail "backup already running"
step=offsite-preflight
remote snapshots --latest 1 >/dev/null 2>&1
step=inventory
work="$(mktemp -d "$base/runtime-run.XXXXXXXX")"
node "$helper" --files0 "$source" | LC_ALL=C sort -z > "$work/list"
archive(){ tar --format=gnu --no-recursion -C "$source" --null --verbatim-files-from -T "$work/list" -cf -; }
step=source-integrity
digest="$(archive 2>/dev/null | sha256sum | awk '{print $1}')"
[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || fail "source digest unavailable"
step=offsite-transfer
snapshot="$(archive 2>/dev/null | remote backup --stdin --stdin-filename runtime-checkpoint.tar --json --tag drvo-runtime-checkpoint 2>/dev/null | jq -er 'select(.message_type=="summary") | .snapshot_id')"
if [[ "$snapshot" =~ ^[a-f0-9]{8,63}$ ]]; then
  snapshot="$(remote snapshots --json "$snapshot" 2>/dev/null | jq -er 'if length == 1 then .[0].id else error("ambiguous snapshot") end')"
fi
[[ "$snapshot" =~ ^[a-f0-9]{64}$ ]] || fail "invalid snapshot ID"
step=offsite-readback
actual="$(remote dump "$snapshot" /runtime-checkpoint.tar 2>/dev/null | sha256sum | awk '{print $1}')"
[[ "$actual" == "$digest" ]] || fail "remote digest mismatch"
# Identifiers and digest belong only in the restricted operator journal.
printf 'PASS: runtime checkpoint byte readback; snapshot=%s sha256=%s\n' "$snapshot" "$digest"
printf 'NOTE: offline structure and bytes verified, not WhatsApp session recoverability.\n'
