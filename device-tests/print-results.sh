#!/usr/bin/env bash
# Prints the report and small copies of the screenshots into the job log, which stays readable through the
# API when artifacts are not. device-tests/read-log.py turns the log back into files.
cd results || exit 0
echo "@@REPORT"
base64 -w 4000 report.json | sed 's/^/@@D /'
echo "@@END report.json"
for f in shots/*.png; do
  [ -e "$f" ] || continue
  j="${f%.png}.jpg"
  convert "$f" -resize '640x640>' -quality 60 "$j" 2>/dev/null || continue
  echo "@@FILE"
  base64 -w 4000 "$j" | sed 's/^/@@D /'
  echo "@@END $(basename "$j")"
done
