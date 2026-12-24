# Working on CineStream

## Setup

```bash
npm ci
cp .env.example .env      # add VITE_TMDB_API_KEY (any value builds; a real key shows real titles)
npm run dev               # http://localhost:3000
```

## Checks

Every pull request runs all of these (`.github/workflows/checks.yml`). The release runs them too before it publishes.

| Command | What it checks |
|---|---|
| `npm run lint` | oxlint. Any warning fails. |
| `npm run typecheck` | TypeScript, app and build config |
| `npm test` | Unit tests (`*.test.ts` next to the code), offline and fast |
| `VITE_TMDB_API_KEY=x npm run build` | Production web bundle |
| `npm run size` | Bundle size budget (`scripts/check-bundle-size.mjs`). Raise a budget in the same commit that needs it, with the reason. |
| `CHROME_PATH=/path/to/chrome npm run smoke` | Walks every screen of the built app in headless Chrome, with stubbed data. Screenshots land in `smoke-shots/`. |
| `./gradlew testReleaseUnitTest` (in `android/`) | JVM tests for the native player's pure rules (`android-overrides/test/java`) |

A quick local run before pushing:

```bash
npm run lint && npm run typecheck && npm test && VITE_TMDB_API_KEY=x npm run build && npm run size && npm run smoke
```

## Android

`android/` is not committed. CI generates it and patches it:

```bash
npx cap add android && npx cap sync android
node scripts/patch-android.mjs --version 0.0.1 --version-code 1
cd android && ./gradlew assembleDebug
```

Native code lives in `android-overrides/java` (CineStream only) and `streamkit/android/java` (shared with AniStream). Keep decisions that need no Android API in `PlayerRules.java` and test them in `android-overrides/test/java`.

## Releases

- **A build is not a release.** Every push to `main` builds and signs the next version, `v<major>.<minor>.<run number>` (the first build of a new major.minor is exactly `v<major>.<minor>.0`), and keeps the APK with the run for 30 days. To build another branch, run **Build CineStream APK** on it by hand. Install that file to test it.
- **Releasing is done by hand.** Go to Actions > **Release to everyone** > Run workflow, with the number of the build run you tested (empty: the newest build of `main`). Every phone is offered that same file, with notes covering everything since the previous release. Its commit must be in `main`.
- To change the major or minor part of the version, edit `version` in `package.json`.
- Release notes are made from commit subjects. The app's "What's new" shows only the subjects, so write them for people who use the app.

## Keeping an eye on things

- **Daily provider health check.** Opens a "Provider health" issue when a provider stops giving streams, and closes it when the provider recovers. To switch a provider off without a release, set `"enabled": false` for it in `provider-config.json` on `main`.
- **Weekly error report.** Summarises the errors the app reported to Supabase in a "Weekly error report" issue. It needs the `SUPABASE_SERVICE_ROLE_KEY` repository secret, and fails without it.

## Adding a stream source

See `docs/provider-architecture.md` > "Adding a source".

## streamkit

`streamkit/` is shared with AniStream and copied in both repositories. When you change it here, copy the change to AniStream as well. So are `src/services/cloudSync.ts`, `src/services/cloudMerge.ts` and `supabase/`. The build warns when the copies differ, and **Release to everyone** refuses to go out (tick `allow_drift` for an urgent fix). Check with `bash .github/scripts/check-shared.sh`.

## Account and sync

Both apps share one Supabase project. The apps work with and without the newest version of these files, and with older app versions signed in to the same account.

- Run `supabase/schema.sql`, then `supabase/errors.sql`, in the Supabase SQL editor after either changes. Both are safe to run again. Until `schema.sql` has been run, deleting an account removes the synced data but not the sign-in.
- The "Reset password" email has to contain the code: in Supabase, open Authentication > Emails > Reset password and add `{{ .Token }}` to the text. Without it people have to paste the link from the email.
- A push names the `updated_at` it was made from, and app versions that do not are recognised by whole milliseconds in that column. Do not set the column in the database.
