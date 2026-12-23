# CineStream

Movie and TV app: React 19 + TypeScript + Vite in a Capacitor 9 Android shell, with a native Media3 player. Sister app: AniStream (`Anistream` repository). Commands, releases and Android steps are in `CONTRIBUTING.md`.

## Watch out

- **Merging to `main` publishes nothing.** It builds a signed APK to test (a run of "Build CineStream APK"; run it by hand to build another branch). The "Release to everyone" workflow then sends that exact file to every user. The app's "What's new" shows commit subjects, so write them for viewers.
- `streamkit/` is shared. Make the same change in AniStream's copy, in its own pull request. AniStream also needs `npm run sync-native` after changes under `streamkit/android/`.
- `android/` is generated. Edit `android-overrides/`, `streamkit/android/` or `scripts/patch-android.mjs` instead.
- Nothing outside `src/providers` imports from inside it except through `index.ts`. Read `docs/provider-architecture.md` before changing stream lookup.
- Both apps have React 19.3, so `<ViewTransition>` works without a new package.

## Where things are

`src/App.tsx` navigation and playback · `src/pages/` screens · `src/components/` · `src/services/` history, sync, TMDB, themes · `src/providers/` stream lookup · `streamkit/src/ui/` shared UI · `src/index.css` and `streamkit/src/styles/` styling · `streamkit/android/java/PlayerScreen.java` native player (shared; `android-overrides/java/ExoPlayerActivity.java` adds what only CineStream has)

## Keep token use low

- Grep first, then read only the lines you need. Never read these whole: `PlayerScreen.java` (4,000+ lines), `package-lock.json`, `WebPlayer.tsx`, `index.css`, `README.md`.
- Send build, test and Gradle output to a file and read the end of it.
- After a failure, rerun only what failed.

## Agents (for both apps)

These live in this repository and work on AniStream too. Use one when its job is a real part of the task. Do small jobs yourself, because each agent starts from nothing. Give it the app, the files and what "done" means.

| Agent | Give it |
|---|---|
| `check-runner` | The full set of checks before a pull request. Runs on a small, cheap model and returns only failures. |
| `ui-motion` | One screen or transition to build. |
| `stability-auditor` | One area that is slow, freezes, leaks or crashes. |
| `install-safety` | Install and Play Protect warnings. |
| `surgeon-reviewer` | A finished, risky diff. |

Third-party sources and licenses: `.claude/THIRD_PARTY.md`.
