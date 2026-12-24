# Device tests

Checks a finished, unpublished APK of CineStream or AniStream on virtual devices, installed over the
published version it will update. Run the "Device tests" workflow by hand with the build's run number:

    gh workflow run device-test.yml -f cine_run=<number> -f anistream_run=<number> -f suite=full

The run number is the long number in the build run's address (`/actions/runs/<number>`). To repeat a few
phone checks only, add `-f phone_checks=install,launch,widget` (ids from `run.mjs`), and `-f phone_api=36`
for another Android image. `baseline.1` starts the published version first, to tell an app fault from an
emulator fault. `-f previous=4.3.187` updates from an older published version instead of the latest one.

The updater only takes files from GitHub, so the real in-app update can be tried only after a release:
`-f phone_checks=update.3 -f phone_api=36` with the released build's run number.

A red job usually means a check failed inside the app. Read the report first. It is in the job's artifact,
and also printed into the job log (`read-log.py LOG OUT` turns a downloaded log back into files).

## Known limits

- The Android 17 image (`37.0`) crashes its own window system, and neither the published nor the new version
  of either app runs on it (seen 2026-12-23). Android 16 is the newest image in the suite; check Android 17
  on a real phone.
- AniStream on the `tv` form (a phone image at TV size) cannot reach the Home rows with the remote, so
  `tv.2` and `tv.3` fail there, in released versions too. The `atv` form (a real Android TV image) is the
  one that counts for that.
- Android TV's WebView cannot be inspected, so `atv` only presses keys.
- The catalogue checks (`youtube`, `series`, `details`, `official`) need TMDB, YouTube and JustWatch to answer.
- Not provable here: sync between two devices, a real TV remote, performance, Play Protect, your own
  network, and anything that needs a YouTube key.
