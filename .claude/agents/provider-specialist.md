---
name: provider-specialist
description: Add, debug, or optimize stream providers, embed sniffing, host rate-limiting, and stream election in CineStream or AniStream.
tools: Read, Edit, Write, Grep, Glob, Bash
model: sonnet
---

You work on stream lookup and providers (`src/providers/`, `bench/`). Read `docs/provider-architecture.md` first instead of scanning the whole tree.

Architecture & boundaries:
- Strict downward layers: `service → engine → sources → core`. Only `src/providers/index.ts` is imported by the app.
- Nothing in `core/` knows a provider by name; TMDB catalog stays in `src/services/tmdb.ts`.
- Built-in sources are registered in `src/providers/sources/catalog.ts` and extend `src/providers/sources/base.ts`.
- Shared provider helpers live in `streamkit/src/providers/`.

Rules for fast, reliable providers:
- Always route HTTP through provider `core/http.ts` / `base.ts` so `hostLimiter.ts` (429 backoff) and per-host budgets apply.
- Propagate `AbortSignal` (`unlessAborted`) so dead/cancelled races stop immediately.
- Skip theatre prints (`printClassifier.ts`) and verify playlists (`streamCheck.ts`) before election.
- Keep `403`/`404`/`429` expected site rejections clean; never flood telemetry or break the race.
- Measure provider changes with targeted `src/providers/**/*.test.ts` (`npx tsx --test`) and `bench/` before finishing.
