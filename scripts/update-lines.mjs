// Updates lines.json with current sportsbook win totals, read off VegasInsider's odds page by a
// cheap AI model through OpenRouter's web fetch. Node 18+, no dependencies. Run from the repo root:
//   OPENROUTER_API_KEY=... node scripts/update-lines.mjs
// Test offline:  LINES_FIXTURE=a.txt,b.txt node scripts/update-lines.mjs   (saved model replies, in order)
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const PAGE = "https://www.vegasinsider.com/nba/odds/win-totals/";
const BOOKS = ["bet365", "BetMGM", "DraftKings", "Caesars", "FanDuel", "HardRock"]; // page column order
// Tried in order until one reply passes every check. DeepSeek is pinned to two hosts because
// dozens serve it, at differing quality and price.
const HOSTS = ["deepinfra/fp8", "parasail/fp8"];
const MODELS = [
  { model: "deepseek/deepseek-v4.1-flash-1214", provider: { order: HOSTS, only: HOSTS } },
  { model: "mistralai/mistral-5-flash" },
];

const load = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {});
const league = load("league.json");
const standings = load("standings.json").teams || {};
const prev = load("lines.json");
const codes = Object.keys(league.teams);
const games = Object.values(standings).reduce((a, [w, l]) => a + w + l, 0) / 2;
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());

const MAX_KEPT = 5; // more teams than this on old lines means the read itself is bad
const STALE_GAMES = 30; // league games (4+ normal nights) without any line moving = old copy of the page

const PROMPT = `Fetch ${PAGE} and read the "Total Wins Odds" table: current NBA season win totals, one row per team, one column per sportsbook, in this order: ${BOOKS.join(", ")}.
A cell such as "o47.5 -130" means a line of 47.5. Use null where a book's cell is empty or shows only a price with no o/u number.
Use only that table. Ignore the "opening odds" list further down the page (those are preseason numbers) and every other table.
Copy every number exactly as shown, even if it looks odd or out of date; a later step checks for that. Never fill a gap from memory, an estimate, another team's row or another page: use null.
Reply with only a JSON object, no commentary, mapping each team code to an array of ${BOOKS.length} entries (number or null) in that book order, e.g. {"OKC":[47.5,47.5,null,47.5,47.5,null]}.
Include all ${codes.length} teams, with six nulls for a team that isn't in the table: ${codes.map((c) => `${c}=${league.teams[c].name}`).join(", ")}.
If the fetch fails, reply {}.`;

async function ask({ model, provider }) {
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model, provider, temperature: 0, max_tokens: 16000,
      messages: [{ role: "user", content: PROMPT }],
      tools: [{ type: "openrouter:web_fetch", parameters: { engine: "openrouter", max_uses: 2, allowed_domains: ["vegasinsider.com"] } }],
    }),
    signal: AbortSignal.timeout(180000),
  });
  const body = await r.text();
  if (!r.ok) throw new Error(`OpenRouter responded ${r.status}: ${body.slice(0, 300)}`);
  const j = JSON.parse(body);
  if (j.error) throw new Error(`OpenRouter error: ${JSON.stringify(j.error).slice(0, 300)}`);
  console.log(`${model} via ${j.provider}: ${j.usage?.prompt_tokens} tokens in, $${j.usage?.cost}`);
  return j.choices?.[0]?.message?.content || "";
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// One team's row -> { line, books }, or throw the reason it can't be trusted.
function readTeam(t, row) {
  if (!Array.isArray(row) || row.length !== BOOKS.length) throw new Error("missing or malformed");
  let got = row.map((v, i) => [BOOKS[i], v]).filter(([, v]) => v !== null);
  for (const [b, v] of got)
    if (typeof v !== "number" || v < 0 || v > 82 || (v * 2) % 1) throw new Error(`bad ${b} line ${JSON.stringify(v)}`);
  // Drop a stale book: 3+ wins away from every other book.
  if (got.length > 2) {
    const stale = got.filter(([b, v]) => got.every(([b2, v2]) => b2 === b || Math.abs(v - v2) >= 3));
    for (const [b, v] of stale) console.log(`Dropped ${b}'s ${v} for ${t}: 3+ wins from every other book`);
    got = got.filter((g) => !stale.includes(g));
  }
  if (got.length < 2) throw new Error(`only ${got.length} usable book lines`);
  const vals = got.map(([, v]) => v);
  if (Math.max(...vals) - Math.min(...vals) >= 3) throw new Error(`books disagree by 3+ wins (${vals.join(", ")})`);
  const line = median(vals);
  const [w, l] = standings[t] || [0, 0];
  if (line < w - 1 || line > 82 - l + 1) throw new Error(`${line} is impossible at ${w}-${l}`);
  // Against our last read: a jump of more than 3 wins overnight is more likely a stale or misread
  // number than news. The limit grows by a win a day, so a real jump gets through soon after.
  const old = prev.teams?.[t];
  if (old) {
    const days = Math.max(1, (new Date(today) - new Date(old.kept || prev.checked)) / 864e5);
    if (Math.abs(line - old.line) > 2 + days) throw new Error(`jumped from ${old.line} to ${line} in ${days} day(s)`);
  }
  return { line, books: Object.fromEntries(got) };
}

// A whole model reply -> { teams, kept }. A team that can't be trusted keeps its last good line,
// marked with the date that line was read. Throws if the reply as a whole looks wrong.
function check(text) {
  const raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const teams = {}, kept = [];
  for (const t of codes) {
    try {
      teams[t] = readTeam(t, raw[t]);
    } catch (err) {
      kept.push(`${t}: ${err.message}`);
      const old = prev.teams?.[t];
      if (old) teams[t] = { ...old, kept: old.kept || prev.checked };
    }
  }
  if (kept.length > MAX_KEPT) throw new Error(`${kept.length} teams unusable (${kept.slice(0, 3).join("; ")}; ...)`);
  const none = codes.filter((t) => !teams[t]);
  if (none.length) throw new Error(`no usable or earlier line for ${none.join(", ")} (${kept.join("; ")})`);
  const used = new Set(codes.flatMap((t) => Object.keys(teams[t].books)));
  if (used.size < 3) throw new Error(`only ${used.size} books found`);
  // Every game has one winner, so 30 teams' wins sum to 1,230.
  const sum = codes.reduce((a, t) => a + teams[t].line, 0);
  if (sum < 1215 || sum > 1245) throw new Error(`lines sum to ${sum}, expected about 1230`);
  if (sum < 1225 || sum > 1235) console.log(`::warning::Lines sum to ${sum}; 1225 to 1235 is normal`);
  // The page also carries the preseason opening list; current lines have moved well off ours.
  const moved = codes.reduce((a, t) => a + Math.abs(teams[t].line - league.teams[t].line), 0) / codes.length;
  if (games > 300 && moved < 2) throw new Error(`lines average only ${moved.toFixed(1)} from the draft lines; looks like preseason numbers`);
  const n = codes.reduce((a, t) => a + Object.keys(teams[t].books).length, 0);
  console.log(`${codes.length - kept.length} of ${codes.length} teams refreshed, ${n} book lines, sum ${sum}`);
  return { teams, kept };
}

const fixtures = process.env.LINES_FIXTURE?.split(",");
if (!fixtures && !process.env.OPENROUTER_API_KEY)
  throw new Error("OPENROUTER_API_KEY is not set (on GitHub it comes from the OPENROUTER_NBA_OVER_UNDER secret)");
// Stop at the first reply that refreshes every team; otherwise use the one that refreshed the most.
let best;
for (const m of fixtures ? fixtures.map((f) => ({ model: f, file: f })) : MODELS) {
  try {
    const got = check(m.file ? readFileSync(m.file, "utf8") : await ask(m));
    if (!best || got.kept.length < best.kept.length) best = { ...got, model: m.model };
    if (!got.kept.length) break;
    console.log(`${m.model} couldn't refresh ${got.kept.join("; ")}`);
  } catch (err) {
    console.log(`::warning::${m.model} failed: ${err.message}`);
  }
}
if (!best) throw new Error("No model returned usable lines; keeping the previous lines.json");
const { teams, kept, model } = best;
for (const k of kept) console.log(`::warning::Kept the ${teams[k.slice(0, 3)].kept} line for ${k}`);

// `checked` = last good read. `changed` / `games` = the date and league games played when any median
// last moved. The page shows no date, so lines that sit still while games go by mean an old copy.
const same = codes.every((t) => prev.teams?.[t]?.line === teams[t].line);
const changed = same ? prev.changed : today;
const gamesThen = same ? prev.games ?? games : games;
if (games - gamesThen >= STALE_GAMES)
  throw new Error(`No line has moved since ${changed}, ${games - gamesThen} games ago; the page looks stale. Keeping the previous lines.json`);
const rows = [...codes].sort().map((t) => `  "${t}": ${JSON.stringify(teams[t])}`).join(",\n");
const head = Object.entries({ checked: today, changed, games: gamesThen, source: PAGE, model, kept: kept.map((k) => k.slice(0, 3)) })
  .map(([k, v]) => ` "${k}": ${JSON.stringify(v)}`).join(",\n");
writeFileSync("lines.json", `{\n${head},\n "teams": {\n${rows}\n }\n}\n`);
console.log(`Wrote lines.json (${today}) from ${model}`);
