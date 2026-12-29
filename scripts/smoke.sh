#!/usr/bin/env bash
# Smoke test against a running server: app shell, service worker, manifest,
# a push + pull between two replicas, notes merged as text, metrics and the
# WebSocket upgrade.
# With ADMIN_TOKEN set (the server's token), also compacts the log and checks
# that a new replica bootstraps from the snapshot.
set -euo pipefail
BASE="${1:-http://127.0.0.1:8787}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
want=15
pass=0
check() { echo "ok  $1"; pass=$((pass + 1)); }

curl -fsS "$BASE/healthz" | grep -q '"status":"ok"' && check healthz
curl -fsS "$BASE/" | grep -q '<div id="root">' && check 'app shell'
curl -fsS "$BASE/sw.js" | grep -q 'ofs-sync:' && check 'service worker'
curl -fsS "$BASE/manifest.webmanifest" | grep -q '"display":"standalone"' && check manifest

hlc=$(printf '%015d:0000:smokeA' "$(($(date +%s) * 1000))")
push=$(curl -fsS -X POST "$BASE/api/sync" -H 'content-type: application/json' -d @- <<JSON
{"protocol":1,"space":"smoke","replica":"smokeA","cursor":0,"ops":[{"id":"smokeA:1","replica":"smokeA","seq":1,"hlc":"$hlc","collection":"tasks","docId":"t1","fields":{"title":"smoke test","done":false},"deps":{"smokeA":0}}]}
JSON
)
echo "$push" | grep -q '"accepted":\["smokeA:1"\]' && check push

pull=$(curl -fsS -X POST "$BASE/api/sync" -H 'content-type: application/json' \
  -d '{"protocol":1,"space":"smoke","replica":"smokeB","cursor":0,"ops":[]}')
echo "$pull" | grep -q '"title":"smoke test"' && check pull

retry=$(curl -fsS -X POST "$BASE/api/sync" -H 'content-type: application/json' -d @- <<JSON
{"protocol":1,"space":"smoke","replica":"smokeA","cursor":1,"ops":[{"id":"smokeA:1","replica":"smokeA","seq":1,"hlc":"$hlc","collection":"tasks","docId":"t1","fields":{"title":"smoke test","done":false},"deps":{"smokeA":0}}]}
JSON
)
echo "$retry" | grep -q '"accepted":\["smokeA:1"\]' && check 'idempotent retry'

curl -fsS "$BASE/api/docs?space=smoke" | grep -q '"title":"smoke test"' && check 'materialized docs'
# Notes are collaborative text: two concurrent edits of one task's notes both survive.
ms=$(($(date +%s) * 1000))
h1=$(printf '%015d:0000:smokeT1' "$ms")
h2=$(printf '%015d:0001:smokeT2' "$ms")
h3=$(printf '%015d:0001:smokeT1' "$ms")
sync_text() { curl -fsS -X POST "$BASE/api/sync" -H 'content-type: application/json' -d "$1"; }
sync_text '{"protocol":1,"space":"smoke-text","replica":"smokeT1","cursor":0,"ops":[{"id":"smokeT1:1","replica":"smokeT1","seq":1,"hlc":"'"$h1"'","collection":"tasks","docId":"t1","fields":{"title":"chores","notes":{"ins":[{"a":null,"s":"Pay rent."}]}},"deps":{"smokeT1":0}}]}' >/dev/null
sync_text '{"protocol":1,"space":"smoke-text","replica":"smokeT2","cursor":1,"ops":[{"id":"smokeT2:1","replica":"smokeT2","seq":1,"hlc":"'"$h2"'","collection":"tasks","docId":"t1","fields":{"notes":{"ins":[{"a":["'"$h1"'",7],"s":" by Friday"}]}},"deps":{"smokeT1":1,"smokeT2":0}}]}' >/dev/null
sync_text '{"protocol":1,"space":"smoke-text","replica":"smokeT1","cursor":1,"ops":[{"id":"smokeT1:2","replica":"smokeT1","seq":2,"hlc":"'"$h3"'","collection":"tasks","docId":"t1","fields":{"notes":{"ins":[{"a":null,"s":"Call the plumber. "}]}},"deps":{"smokeT1":1}}]}' >/dev/null
curl -fsS "$BASE/api/docs?space=smoke-text" | grep -q '"notes":"Call the plumber. Pay rent by Friday."' &&
  check 'notes merge as text'
refused=$(sync_text '{"protocol":1,"space":"smoke-text","replica":"smokeT1","cursor":3,"ops":[{"id":"smokeT1:3","replica":"smokeT1","seq":3,"hlc":"'"$h3"'","collection":"tasks","docId":"t1","fields":{"notes":"whole text"},"deps":{"smokeT1":2,"smokeT2":1}}]}')
grep -q 'must be a text edit' <<<"$refused" && check 'whole-string notes refused'

curl -fsS "$BASE/metrics" | grep -q '^ofs_ops_appended_total' && check metrics
devices=$(curl -fsS "$BASE/api/devices?space=smoke")
grep -q '"replica":"smokeA"' <<<"$devices" && grep -q '"replica":"smokeB","firstSeenAt"' <<<"$devices" &&
  check 'device presence'

code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  "$BASE/ws?space=smoke" || true)
[ "$code" = "101" ] && check 'websocket upgrade'

# A private space: the first owner key closes it, a view-only key can pull but not push.
private="smoke-private-$(date +%s)-$$"
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
new_key() { sed -E 's/.*"key":"(ofsk_[^"]+)".*/\1/'; }
owner=$(curl -fsS -X POST "$BASE/api/keys" -H 'content-type: application/json' \
  -d '{"space":"'"$private"'","role":"owner"}' | new_key)
viewer=$(curl -fsS -X POST "$BASE/api/keys" -H 'content-type: application/json' -H "authorization: Bearer $owner" \
  -d '{"space":"'"$private"'","role":"viewer","label":"smoke"}' | new_key)
[ "$(status "$BASE/api/docs?space=$private")" = 401 ] &&
  [ "$(status "$BASE/api/docs?space=$private" -H "authorization: Bearer $viewer")" = 200 ] &&
  check 'private space needs a key'
h4=$(printf '%015d:0000:smokeV' "$ms")
[ "$(status -X POST "$BASE/api/sync" -H 'content-type: application/json' -H "authorization: Bearer $viewer" \
  -d '{"protocol":1,"space":"'"$private"'","replica":"smokeV","cursor":0,"ops":[{"id":"smokeV:1","replica":"smokeV","seq":1,"hlc":"'"$h4"'","collection":"tasks","docId":"t1","fields":{"title":"no"},"deps":{"smokeV":0}}]}')" = 403 ] &&
  check 'view-only key cannot push'

if [ -n "$ADMIN_TOKEN" ]; then
  want=$((want + 3))
  curl -fsS -X POST "$BASE/api/admin/compact?space=smoke&retain=0" -H "authorization: Bearer $ADMIN_TOKEN" |
    grep -q '"space":"smoke"' && check 'admin compaction'
  boot=$(curl -fsS -X POST "$BASE/api/sync" -H 'content-type: application/json' \
    -d '{"protocol":1,"space":"smoke","replica":"smokeC","cursor":0,"ops":[]}')
  # (here-strings, not echo | grep -q: grep exiting early would SIGPIPE echo under pipefail)
  grep -q '"snapshot":{"at":' <<<"$boot" && grep -q '"value":"smoke test"' <<<"$boot" && check 'snapshot bootstrap'
  curl -fsS -X DELETE "$BASE/api/admin/devices?space=smoke&replica=smokeC" -H "authorization: Bearer $ADMIN_TOKEN" |
    grep -q '"forgotten":true' && ! grep -q '"replica":"smokeC"' <<<"$(curl -fsS "$BASE/api/devices?space=smoke")" &&
    check 'forget device'
fi

echo "$pass/$want checks passed"
[ "$pass" -eq "$want" ]
