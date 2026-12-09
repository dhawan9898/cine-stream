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

- **Every push to `main` publishes a beta.** That's a GitHub pre-release, `v<major>.<minor>.<run number>`; the first build of a new major.minor is exactly `v<major>.<minor>.0` (so bumping to 4.0.x publishes `v4.0.0`). Phones with Settings > **Get Beta Updates** turned on are offered it.
- **Stable is promoted by hand.** Go to Actions > **Promote release to stable** > Run workflow. Leave the tag empty to promote the newest beta. Every phone is then offered it, with notes covering everything since the previous stable.
- To change the major or minor part of the version, edit `version` in `package.json`.
- Release notes are made from commit subjects. The app's "What's new" shows only the subjects, so write them for people who use the app.

## Keeping an eye on things

- **Daily provider health check.** Opens a "Provider health" issue when a provider stops giving streams, and closes it when the provider recovers. To switch a provider off without a release, set `"enabled": false` for it in `provider-config.json` on `main`.
- **Weekly error report.** Summarises the errors the app reported to Supabase in a "Weekly error report" issue. It needs the `SUPABASE_SERVICE_ROLE_KEY` repository secret.

## Adding a stream source

See `docs/provider-architecture.md` > "Adding a source".

## streamkit

`streamkit/` is shared with AniStream and copied in both repositories. When you change it here, copy the change to AniStream as well. CI warns when the two copies differ.
