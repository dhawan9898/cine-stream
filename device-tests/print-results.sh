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
  ffmpeg -nostdin -loglevel error -y -i "$f" -vf "scale=640:640:force_original_aspect_ratio=decrease" -q:v 6 "$j" || continue
  echo "@@FILE"
  base64 -w 4000 "$j" | sed 's/^/@@D /'
  echo "@@END $(basename "$j")"
done
