#!/bin/bash
cd "$(dirname "$0")"
sw_vers; date; T=$(mktemp -d)
swiftc -o "$T/day" day.swift || exit 1
gh release download v3.252 -R Kr1xxxx/OTS -p '*.zip' -D "$T" && ditto -x -k "$T"/*.zip "$T/app"
APP=$(find "$T/app" -maxdepth 2 -name '*.app' | head -1); echo "app $APP"
node -e "require('../helpers/without-login').withoutLogin(process.argv[1])" "$APP" || echo "no withoutLogin"
zone() { node -e 'const s=+process.argv[1];const m=Math.ceil((Date.now()+s*1000)/6e4);let o=1440-m%1440;if(o>720)o-=1440;const p=v=>String(v).padStart(2,"0"),a=Math.abs(o);console.log((o<0?"-":"+")+p(Math.floor(a/60))+p(a%60)+" "+new Date(m*6e4).toISOString())' "$1"; }
read -r off when < <(zone 40); echo "midnight for TZ at $when offset $off"
colon="${off:0:3}:${off:3:2}"
TZ="GMT$off" "$T/day" gmt-hhmm & P1=$!
TZ="GMT$colon" "$T/day" gmt-colon & P2=$!
TZ="GMT$off" "$T/day" gmt-hhmm-app app & P3=$!
"$T/day" plain & P4=$!
"$T/day" plain-app app & P5=$!
mkdir "$T/data"
TZ="GMT$off" TRADE_APP_DATA_DIR="$T/data" "$APP/Contents/MacOS/TradeOrderSystem" & A=$!
sleep 170; date
kill -0 $A && echo "TZ: app alive" || { wait $A; echo "TZ: app gone, status $?"; }
kill $P1 $P2 $P3; kill -9 $A; sleep 3
echo "== clock"
mkdir "$T/data2"
TRADE_APP_DATA_DIR="$T/data2" "$APP/Contents/MacOS/TradeOrderSystem" & B=$!
sleep 25
BEFORE=$(date +%s); S=$SECONDS
sudo date "$(date +%m%d)2359$(date +%Y).30"; date
"$T/day" after-shift & P6=$!
sleep 90
sudo date -r $((BEFORE + SECONDS - S)) +%s >/dev/null
sudo date "$(date -r $((BEFORE + SECONDS - S)) +%m%d%H%M%Y.%S)"; date
kill -0 $B && echo "CLOCK: app alive" || { wait $B; echo "CLOCK: app gone, status $?"; }
kill -9 $B $P4 $P5 $P6; ls -t ~/Library/Logs/DiagnosticReports | head
