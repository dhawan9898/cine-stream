# Device tests

Checks a finished, unpublished APK of CineStream or AniStream on virtual devices, installed over the
published version it will update. Run the "Device tests" workflow by hand with the build's run number:

    gh workflow run device-test.yml -f cine_run=<number> -f anistream_run=<number> -f suite=full

A red job usually means a check failed inside the app. Read the report first. It is in the job's artifact,
and also printed into the job log (`read-log.py LOG OUT` turns a downloaded log back into files).

## Known limits

- AniStream on the `tv` form (a phone image at TV size) cannot reach the Home rows with the remote, so
  `tv.2` and `tv.3` fail there, in released versions too. The `atv` form (a real Android TV image) is the
  one that counts for that.
- Android TV's WebView cannot be inspected, so `atv` only presses keys.
- The catalogue checks (`youtube`, `series`, `details`, `official`) need TMDB, YouTube and JustWatch to answer.
- Not provable here: sync between two devices, a real TV remote, performance, Play Protect, your own
  network, and anything that needs a YouTube key.
