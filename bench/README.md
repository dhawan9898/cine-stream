# Provider benchmark

Asks **every provider for every title** in two lists and reports what each one can do on its own:
how often it has the title, how fast it answers, and what its streams carry.

- `titles/regional.json`: about 200 Indian titles (Telugu, Tamil, Hindi, Malayalam, Kannada, plus a few
  Bengali, Marathi and Punjabi), movies and series.
- `titles/world.json`: about 200 international titles (Hollywood plus Korean, Japanese, European), movies and series.

Each entry is a title, year, kind and original language; TMDB gives the id at run time (cached in `.cache/`).
Series are asked for S1E1 unless the entry says otherwise. To add titles, add lines to the lists.

## Running

- **GitHub Actions** (recommended: the sites refuse many networks): *Actions > Provider benchmark > Run
  workflow*, or add the `run-benchmark` label to a pull request. The report is the job summary, and
  `results.json` is kept as an artifact for 30 days.
- **Locally:** `TMDB_API_KEY=... npx tsx bench/run.ts [options]`

| Option | Default | |
|---|---|---|
| `--set regional\|world\|all` | `all` | Which list |
| `--providers a,b` | every provider | Provider ids from `src/providers/sources/catalog.ts` |
| `--limit N` | every title | Titles per list, spread over the list |
| `--concurrency N` | 4 | Titles at once per provider (providers run side by side) |
| `--timeout ms` | 20000 | Per lookup |
| `--sniff` | off | Open embed pages in headless Chrome (`CHROME_PATH`) and record whether they give a stream |
| `--sniff-sample N` | 40 | Embed pages sniffed per provider and list (each takes up to 15 s) |
| `--out dir` | `bench/results` | Where `results.json`, `results.jsonl` (written as it goes) and `report.md` go |

## What a row says

| Outcome | Meaning |
|---|---|
| `direct` | A direct HLS / DASH / MP4 stream from plain requests. It is then loaded once (`playable`) and its playlist read (height, length, audio languages) |
| `embed` | Only a player page, which the app's WebView sniffer has to open. With `--sniff`, `sniff` says whether headless Chrome got a stream from it |
| `none` | The provider answered and has nothing for the title |
| `blocked` | Refused by the site's firewall (Cloudflare) from this network. The app on a phone is often let through |
| `error` | Requests failed (the site moved, an API changed). `error` names the host and the failure |
| `timeout` | No answer within the time limit |

A lookup counts as **usable** when it gave a direct stream that loaded, or an embed page that the sniffer turned into a stream.
