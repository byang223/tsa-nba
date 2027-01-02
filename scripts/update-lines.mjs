// Updates lines.json with current sportsbook win totals, read off VegasInsider's odds page by a
// cheap AI model through OpenRouter's web fetch. Node 18+, no dependencies. Run from the repo root:
//   OPENROUTER_API_KEY=... node scripts/update-lines.mjs
// Test offline:  LINES_FIXTURE=reply.txt node scripts/update-lines.mjs   (a saved model reply)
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

const PROMPT = `Fetch ${PAGE} and read the "Total Wins Odds" table: current NBA season win totals, one row per team, one column per sportsbook, in this order: ${BOOKS.join(", ")}.
A cell such as "o47.5 -130" means a line of 47.5. Use null where a book's cell is empty or shows only a price with no o/u number.
Ignore the "opening odds" list further down the page and every other table.
Reply with only a JSON object, no commentary, mapping each team code to an array of ${BOOKS.length} entries (number or null) in that book order, e.g. {"OKC":[47.5,47.5,null,47.5,47.5,null]}.
Include all ${codes.length} teams: ${codes.map((c) => `${c}=${league.teams[c].name}`).join(", ")}.
Copy only numbers you see on the fetched page. If the fetch fails, reply {}.`;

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

// Turn a model reply into { ABBR: { line, books } }, or throw if anything looks wrong.
function check(text) {
  const raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const teams = {};
  const used = new Set();
  for (const t of codes) {
    if (!Array.isArray(raw[t]) || raw[t].length !== BOOKS.length) throw new Error(`${t} is missing or malformed`);
    let got = raw[t].map((v, i) => [BOOKS[i], v]).filter(([, v]) => v !== null);
    for (const [b, v] of got)
      if (typeof v !== "number" || v < 0 || v > 82 || (v * 2) % 1) throw new Error(`${t} has a bad ${b} line: ${JSON.stringify(v)}`);
    // Drop a stale book: 3+ wins away from every other book.
    if (got.length > 2) {
      const stale = got.filter(([b, v]) => got.every(([b2, v2]) => b2 === b || Math.abs(v - v2) >= 3));
      for (const [b, v] of stale) console.log(`Dropped ${b}'s ${v} for ${t}: 3+ wins from every other book`);
      got = got.filter((g) => !stale.includes(g));
    }
    if (got.length < 2) throw new Error(`${t} has only ${got.length} usable lines`);
    got.forEach(([b]) => used.add(b));
    const line = median(got.map(([, v]) => v));
    const [w, l] = standings[t] || [0, 0];
    if (line < w - 1 || line > 82 - l + 1) throw new Error(`${t} line ${line} is impossible at ${w}-${l}`);
    teams[t] = { line, books: Object.fromEntries(got) };
  }
  // Every game has one winner, so 30 teams' wins sum to 1,230.
  const sum = codes.reduce((a, t) => a + teams[t].line, 0);
  if (sum < 1215 || sum > 1245) throw new Error(`lines sum to ${sum}, expected about 1230`);
  if (used.size < 3) throw new Error(`only ${used.size} books found`);
  // The page also carries the preseason opening list; current lines have moved well off ours.
  const games = Object.values(standings).reduce((a, [w, l]) => a + w + l, 0) / 2;
  const moved = codes.reduce((a, t) => a + Math.abs(teams[t].line - league.teams[t].line), 0) / codes.length;
  if (games > 300 && moved < 2) throw new Error(`lines average only ${moved.toFixed(1)} from the draft lines; looks like preseason numbers`);
  const n = codes.reduce((a, t) => a + Object.keys(teams[t].books).length, 0);
  console.log(`${codes.length} teams, ${n} book lines, sum ${sum}`);
  return teams;
}

let teams, model;
if (process.env.LINES_FIXTURE) {
  teams = check(readFileSync(process.env.LINES_FIXTURE, "utf8"));
  model = "fixture";
} else {
  if (!process.env.OPENROUTER_API_KEY)
    throw new Error("OPENROUTER_API_KEY is not set (on GitHub it comes from the OPENROUTER_NBA_OVER_UNDER secret)");
  for (const m of MODELS) {
    try {
      teams = check(await ask(m));
      model = m.model;
      break;
    } catch (err) {
      console.log(`::warning::${m.model} failed: ${err.message}`);
    }
  }
  if (!teams) throw new Error("No model returned usable lines; keeping the previous lines.json");
}

// `checked` = last good read. `changed` = last time any median moved. Some line moves most days in
// season, so a long gap suggests we're being served an old copy of the page.
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const same = codes.every((t) => prev.teams?.[t]?.line === teams[t].line);
const changed = same ? prev.changed : today;
if ((new Date(today) - new Date(changed)) / 864e5 >= 4)
  console.log(`::warning::No line has moved since ${changed}; the page may be stale`);
const rows = [...codes].sort().map((t) => `  "${t}": ${JSON.stringify(teams[t])}`).join(",\n");
const head = Object.entries({ checked: today, changed, source: PAGE, model }).map(([k, v]) => ` "${k}": ${JSON.stringify(v)}`).join(",\n");
writeFileSync("lines.json", `{\n${head},\n "teams": {\n${rows}\n }\n}\n`);
console.log(`Wrote lines.json (${today}) from ${model}`);
