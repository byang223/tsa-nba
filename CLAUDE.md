# CLAUDE.md

Tracker site for a private NBA Over/Under win-total league (2026-27 season, 11 managers).
Static site on GitHub Pages + a GitHub Action that refreshes standings. No backend, no build
step, no dependencies.

## Files

| File | What it is |
|---|---|
| `index.html` | The entire site: HTML, CSS and JS in one file. Reads `league.json` and `standings.json` at load. |
| `league.json` | Hand-edited source of truth: every team's line and every manager's picks and nugget count. |
| `standings.json` | Bot-written. `{ asOf, updated, teams: {ABBR: [W, L]}, decided: {ABBR: "YYYY-MM-DD"} }`. Don't hand-edit except to reset. |
| `scripts/update-standings.mjs` | Node 18+ script, no deps. Fetches ESPN standings and rewrites `standings.json`. |
| `.github/workflows/update-standings.yml` | `workflow_dispatch` only (no GitHub cron). Triggered on a schedule by cron-job.org through the GitHub API, or by hand. Runs the script and commits if anything changed. One run at a time (`concurrency: standings`). |
| `lines.json` | Bot-written once a day: current sportsbook win totals. `{ checked, changed, games, source, model, kept: [ABBR], teams: {ABBR: {line, books, kept?}} }`. `line` is the median across books. |
| `scripts/update-lines.mjs` | Node 18+ script, no deps. Has an AI model read the odds page through OpenRouter and rewrites `lines.json`. |
| `.github/workflows/update-projections.yml` | Daily GitHub cron (15:23 UTC) plus `workflow_dispatch`. Runs the lines script and commits. Needs the repo secret `OPENROUTER_NBA_OVER_UNDER` (passed to the script as `OPENROUTER_API_KEY`). |

## League rules (as the code implements them)

- Each manager has 5 picks of over/under on a team's win line. **Order in `picks` matters:** the first
  two are Phase 1 (exclusive, **2 pts**), the last three are Phase 2 (shared, **1 pt**).
- A pick is **locked** (hit) once it's mathematically clinched: over → `W > line`; under → `82 - L < line`.
  It's **dead** when the reverse is clinched. Lines are all `.5`, so there are no pushes.
- Four bonus categories, +1 each, and ties all get the point:
  - **Apex Over:** the over pick (among all managers' overs) furthest ahead of its line on pace.
  - **Abyss Under:** the under pick furthest under its line on pace.
  - **First to Clinch:** manager(s) whose pick locked on the earliest `decided` date.
  - **First Eliminated:** manager(s) whose pick died on the earliest `decided` date.
- **Locked pts** = clinched picks + First-to-Clinch/First-Eliminated bonuses (which are permanent once set).
- **Projected pts** = picks ahead of pace + all four bonuses. The leaderboard sorts by projected.
- **Tiebreaker / Net wins** = sum over picks of signed pace differential (`proj - line` for overs, `line - proj` for unders), where `proj = W/G * 82`.
- **Bottom three** on the leaderboard (shaded) owe their `nuggets` count (McNugget punishment).

## How the pieces fit

- `index.html` has a **duplicate, embedded copy** of the lines (`T`) and picks (`M`) as a fallback
  for when it's opened without the JSON files. `league.json` overrides it on load. If you change
  lines or picks, edit `league.json` **and** keep the embedded `T`/`M` in sync, or you'll get
  confusing behavior opening the file locally.
- `decided[team]` records the **slate a team's line was settled on** (either direction) and is
  never overwritten. The site uses it for the First-to-Clinch/Eliminated bonuses, where picks
  decided on the same slate tie. A slate is the **ET tip-off date** of the deciding game, so a
  Friday night game that ends at 12:01am Saturday counts as Friday. The date comes from the
  game itself, not from when the bot ran, so run timing never affects it.
- `updated` is an ISO UTC timestamp of the last run where `teams` or `decided` actually changed.
  The site shows it in the viewer's local time zone ("Standings updated Oct 28, 11:09 PM PDT").
  It deliberately is **not** bumped on runs that find nothing new: the workflow commits whenever
  `standings.json` changes, so a per-run timestamp would commit every 5 minutes.
- `asOf` is a fallback label (used if `updated` is missing): before 4pm ET it shows yesterday's
  date (last finished slate). It changes once a day, which causes one extra bot commit per day.
- `?demo` in the URL shows a slider that simulates 0–82 games with deterministic fake standings
  (in demo mode `decided` values are game numbers, not dates). 0 = back to live data.
- JSON is fetched with `cache: "no-store"` so Pages caching doesn't hide fresh standings.

## Standings script

- ESPN unofficial endpoint: `site.api.espn.com/apis/v2/sports/basketball/nba/standings?season=2027&seasontype=2`.
  ESPN's season is the **ending year** (2026-27 → `2027`). Override with `SEASON` / `SEASON_TYPE` env vars.
- `ALIAS` maps ESPN abbreviations to ours (`GS→GSW`, `NY→NYK`, `SA→SAS`, `NO→NOP`, `UTAH→UTA`, `WSH→WAS`).
  Team keys in `league.json` must use the mapped (3-letter) form.
- `collect()` walks the payload for `{team, stats}` nodes and skips any subtree tagged with a
  different season type. That's the preseason fix; preseason records leaked in before.
- Safety checks that make it refuse to write (exit nonzero, so the Action fails visibly):
  any `league.json` team missing from ESPN, any team with more than 82 games, or total games
  going *down* vs. the previous `standings.json`. If ESPN has no regular-season data yet, it
  exits 0 without touching anything.
- **Dating a decided line:** when a team's line newly becomes decided, the script fetches that
  team's schedule (`.../nba/teams/{espnId}/schedule?season=2027&seasontype=2`), replays its
  completed regular-season games in order, and takes the ET date of the game where the line
  became settled. Safeguards:
  - If the schedule's W-L doesn't match the standings (e.g. ESPN lists a game the standings
    don't count, like the NBA Cup final), it uses the latest completed game's date and logs a
    `::warning::`.
  - If the lookup fails, the team is left undecided and retried next run (warning logged). It
    never records a guessed date, since decided dates are permanent.
  - ESPN team ids come from the standings payload (`team.id`).
- Offline test: `ESPN_FIXTURE=fixture.json node scripts/update-standings.mjs` (run from repo root;
  the script reads/writes relative paths).

## Projections tab and sportsbook lines

- `index.html` has two tabs, switched by URL hash: the original page (default) and `#projections`.
  The Projections tab is a **placeholder**; nothing on the site reads `lines.json` yet. The
  simulation (expected points, bottom-three odds) is planned as a later step in the daily workflow.
- `lines.json` holds *current* market lines. The league's fixed draft lines stay in `league.json`.
- The script tries DeepSeek (pinned to two hosts) and stops if every team refreshes. Otherwise it also
  tries Mistral and uses whichever reply refreshed more teams. Each model call costs about 1 to 3 cents.
- The prompt only tells the model what to read (that table only, exact numbers, null rather than a
  guess). Judging the numbers happens in the script, and the model is never shown the previous lines,
  so it can't just repeat them.
- **Per-team checks.** A team keeps its last good line if it's missing, has fewer than 2 usable books,
  its books disagree by 3+ wins, the line is impossible for its record, or it moved more than 3 wins
  since the last read (the limit grows by 1 a day, so a real jump gets through). Kept teams are listed
  in `kept`, carry the date their line was read (`teams[t].kept`), and log a warning. A single book
  3+ wins from every other book is dropped first.
- **Whole-reply checks.** A reply is rejected if more than 5 teams would be kept, lines sum outside
  1,215 to 1,245 (outside 1,225 to 1,235 just warns), or they look like the preseason list further
  down the same page. If no reply passes, the run exits nonzero and the last good `lines.json` stays.
- **Stale page.** The page shows no date, so `changed` and `games` record the date and league games
  played when any median last moved. If 30+ games pass with no movement, the run fails.
- Late in the season books may pull lines for settled teams, which would trip the 5-kept-teams limit.
- VegasInsider's terms prohibit scraping and republishing. Bryan knows and chose to go ahead.
- Offline test: `LINES_FIXTURE=a.txt,b.txt node scripts/update-lines.mjs`, with saved model replies in the order tried.

## Common tasks

- **Fix a pick or line typo:** edit `league.json` (and the embedded copy in `index.html`).
- **Reset standings** (e.g. bad data got committed): set `standings.json` back to
  `{"asOf":"","teams":{},"decided":{}}`. This also clears `decided`, so the clinch bonuses are
  recomputed from the next run's date. The games-went-down check compares against the file, so
  resetting is also how you get past it.
- **Force a refresh:** Actions tab → "Update standings" → Run workflow.
- **External trigger:** cron-job.org sends `POST https://api.github.com/repos/byang223/tsa-nba/actions/workflows/update-standings.yml/dispatches`
  with body `{"ref":"main"}` and a token with Actions read/write on this repo. If standings stop updating, check that
  the cron-job.org job is still active and its token hasn't expired. Renaming the workflow file breaks that URL.
- **Preview locally:** serve the folder (e.g. `npx serve .` or `python -m http.server`). Opening
  `index.html` as a file won't load the JSON, so it falls back to the embedded data with 0-0 records.

## Conventions

- Keep it dependency-free and single-file. No framework, bundler, or `package.json`.
- `index.html` JS is deliberately terse/minified-style. Match the existing style for small edits.
- Theming uses CSS variables on `:root` with light/dark via `prefers-color-scheme` and `data-theme`.
- The bot commits only `standings.json` and `lines.json`, as `standings-bot`. Pull before pushing, because the Action
  commits to `main` every few hours.
