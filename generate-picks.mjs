import { writeFileSync, readFileSync } from 'fs';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ODDS_API_KEY   = process.env.ODDS_API_KEY;

// Name a current model explicitly, and check the reply came from it.
//
// Google retires models by silently re-routing them rather than failing. On
// 2026-12-01 `gemini-2.5-flash` began resolving to `gemini-3.5-flash-lite`,
// which answers this prompt WITHOUT running a search: every board from Dec 2 to
// Dec 23 cited injuries and form it had never looked up, and the Action stayed
// green throughout. Check https://ai.google.dev/gemini-api/docs/deprecations
// when the "[model]" warning below appears.
const GEMINI_MODEL = 'gemini-3.8-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
const GEMINI_TIMEOUT_MS = 180_000;

/** Pull the answer text and evidence of searching out of a Gemini response. */
function readGemini(json) {
  const cand = json.candidates?.[0];
  // Gemini 3 can split an answer over several parts and mark thinking ones.
  const parts = (cand?.content?.parts ?? []).filter((p) => !p.thought && p.text);
  if (json.modelVersion && !json.modelVersion.startsWith(GEMINI_MODEL)) {
    console.error(`  [model] asked for ${GEMINI_MODEL} but ${json.modelVersion} answered  <-- RE-ROUTED`);
  }
  return {
    text: parts.map((p) => p.text).join(''),
    sources: cand?.groundingMetadata?.groundingChunks?.length ?? 0,
    queries: cand?.groundingMetadata?.webSearchQueries?.length ?? 0,
    finishReason: cand?.finishReason,
    usage: json.usageMetadata ?? {},
  };
}

// Earliest ET hour a board may be built. Before this, injury reports and lines
// for the day are too thin to be worth publishing.
const EARLIEST_ET_HOUR = 6;

/**
 * Why this run should do nothing, or null if it should generate.
 *
 * The workflow fires hourly because GitHub starts scheduled jobs hours late
 * (6-15h in December 2026), so most runs find the work already done. Decided
 * before any API is called, so a skipped run costs nothing.
 */
function skipReason(now, dateStr, current) {
  if (process.env.PICKS_FORCE === 'true' || process.env.PICKS_DRY_RUN) return null;
  const hour = Number(now.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }));
  if (hour < EARLIEST_ET_HOUR) return `it is before ${EARLIEST_ET_HOUR} AM ET`;
  const published = current?.date === dateStr
    && (current.sports ?? []).some((s) => (s.picks?.length ?? 0) > 0);
  return published ? `picks for ${dateStr} are already published` : null;
}

// ─── Season calendar ───────────────────────────────────────────────────────
const SEASON_MONTHS = {
  NBA:      [10, 11, 12, 1, 2, 3, 4, 5, 6],
  NHL:      [10, 11, 12, 1, 2, 3, 4, 5, 6],
  MLB:      [4, 5, 6, 7, 8, 9, 10],
  NFL:      [9, 10, 11, 12, 1, 2],
  NCAAF:    [8, 9, 10, 11, 12, 1],
  NCAAB:    [11, 12, 1, 2, 3, 4],
  MLS:      [3, 4, 5, 6, 7, 8, 9, 10, 11],
  UFC:      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  UCL:      [9, 10, 11, 12, 2, 3, 4, 5, 6],
  UEL:      [9, 10, 11, 12, 2, 3, 4, 5, 6],
  WORLDCUP: [6, 7],
};

const ESPN_MAP = {
  NBA:      { sport: 'basketball', league: 'nba' },
  NHL:      { sport: 'hockey',     league: 'nhl' },
  MLB:      { sport: 'baseball',   league: 'mlb' },
  NFL:      { sport: 'football',   league: 'nfl' },
  NCAAF:    { sport: 'football',   league: 'college-football' },
  NCAAB:    { sport: 'basketball', league: 'mens-college-basketball' },
  MLS:      { sport: 'soccer',     league: 'usa.1' },
  UFC:      { sport: 'mma', league: 'ufc' },
  UCL:      { sport: 'soccer',     league: 'uefa.champions' },
  UEL:      { sport: 'soccer',     league: 'uefa.europa' },
  WORLDCUP: { sport: 'soccer',     league: 'fifa.world' },
};

const ODDS_SPORT_KEY = {
  NBA:      'basketball_nba',
  NHL:      'icehockey_nhl',
  MLB:      'baseball_mlb',
  NFL:      'americanfootball_nfl',
  NCAAF:    'americanfootball_ncaaf',
  NCAAB:    'basketball_ncaab',
  MLS:      'soccer_usa_mls',
  UFC:      'mma_mixed_martial_arts',
  UCL:      'soccer_uefa_champs_league',
  UEL:      'soccer_uefa_europa_league',
  WORLDCUP: 'soccer_fifa_world_cup',
};

const MAX_SPORTS = 8;

// Set when an Odds API call fails for any reason (most often the 500/month free
// allowance running out). Picks then fall back to ESPN's free schedule with
// Gemini sourcing lines by search, clearly flagged, rather than publishing an
// empty file.
let oddsUnavailable = false;

// Sports that only run on Saturday (day 6) — UFC events are almost always Saturday cards
const SATURDAY_ONLY = new Set(['UFC']);

// Maximum games to put in front of Gemini for a given sport.
//
// NCAAF Saturdays carry 100+ games against MLB's ~15. Handing the model the full
// board costs nothing extra at the Odds API (billing is per market x region, not
// per game) but it buries the handful of games worth betting in a wall of
// mismatches, and pick quality drops. Everything else is small enough to pass
// through whole.
const SLATE_CAP = { NCAAF: 25, NCAAB: 25 };

/**
 * Trim a slate to the games most likely to be worth a pick.
 *
 * Ranks by how close the moneyline is: a game priced near a coin flip has a real
 * market disagreement, while a 40-point blowout has no bettable edge. Games with
 * no odds sort last — without a line there is nothing to evaluate. Ties keep the
 * original ESPN ordering, which is roughly by start time.
 */
function capSlate(sport, gameList, oddsMap, hasEspnGames) {
  const cap = SLATE_CAP[sport];
  if (!cap || gameList.length <= cap) return gameList;

  const competitiveness = (g) => {
    const odds = hasEspnGames
      ? matchOdds(g, oddsMap)
      : Object.values(oddsMap).find((o) => o.awayTeam === g.awayName);
    if (!odds?.bestML) return Number.POSITIVE_INFINITY;
    return Math.abs(toImplied(odds.bestML.awayOdds) - toImplied(odds.bestML.homeOdds));
  };

  const ranked = gameList
    .map((g, i) => ({ g, i, score: competitiveness(g) }))
    .sort((a, b) => (a.score - b.score) || (a.i - b.i))
    .slice(0, cap);

  console.log(`  ${sport}: slate capped ${gameList.length} -> ${cap} games (closest lines kept)`);
  // Restore schedule order so the prompt still reads chronologically.
  return ranked.sort((a, b) => a.i - b.i).map((r) => r.g);
}

/** American odds -> implied probability (0-1). */
function toImplied(american) {
  if (typeof american !== 'number' || Number.isNaN(american)) return 0.5;
  return american > 0 ? 100 / (american + 100) : -american / (-american + 100);
}

function getInSeasonSports(month, dateStr) {
  // Test override: PICKS_ONLY_SPORTS=NFL node generate-picks.mjs
  // Lets an out-of-season sport be exercised against live data before its
  // season opens. Unset in the scheduled workflow, so cron behaviour is normal.
  const override = process.env.PICKS_ONLY_SPORTS;
  if (override) {
    return override.split(',').map(s => s.trim().toUpperCase()).filter(s => SEASON_MONTHS[s]);
  }

  const dayOfWeek = new Date(dateStr + 'T12:00:00Z').getUTCDay(); // 0=Sun, 6=Sat
  return Object.entries(SEASON_MONTHS)
    .filter(([sport, months]) => {
      if (!months.includes(month)) return false;
      if (SATURDAY_ONLY.has(sport) && dayOfWeek !== 6) return false;
      return true;
    })
    .map(([sport]) => sport)
    .slice(0, MAX_SPORTS);
}

// ─── ESPN ──────────────────────────────────────────────────────────────────
async function fetchTeamLast5(sport, teamAbbrev) {
  if (!teamAbbrev) return [];
  const espn = ESPN_MAP[sport];
  if (!espn) return [];
  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/teams/${teamAbbrev}/schedule`
    );
    if (!res.ok) return [];
    const data = await res.json();
    const events = data.events ?? [];
    const completed = events.filter(e => e.competitions?.[0]?.status?.type?.completed);
    return completed.slice(-5).map(e => {
      const comps = e.competitions?.[0]?.competitors ?? [];
      const myTeam = comps.find(c => c.team?.abbreviation?.toLowerCase() === teamAbbrev.toLowerCase());
      if (!myTeam) return '?';
      return myTeam.winner ? 'W' : 'L';
    });
  } catch { return []; }
}

function matchPickToGame(pick, games) {
  const raw = (pick.game ?? '').replace(/ vs\. /gi, ' vs ');
  const parts = raw.includes(' vs ') ? raw.split(' vs ') : raw.split(' @ ');
  if (parts.length !== 2) return null;
  const awayKey = parts[0].trim().toLowerCase().split(/\s+/).pop() ?? '';
  const homeKey = parts[1].trim().toLowerCase().split(/\s+/).pop() ?? '';
  for (const g of games) {
    const gAwayKey = (g.awayName ?? '').toLowerCase().split(/\s+/).pop() ?? '';
    const gHomeKey = (g.homeName ?? '').toLowerCase().split(/\s+/).pop() ?? '';
    if (gAwayKey === awayKey && gHomeKey === homeKey) return g;
  }
  return null;
}

async function fetchEspnGames(sport, dateStr) {
  const espn = ESPN_MAP[sport];
  if (!espn) return [];
  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/scoreboard?dates=${dateStr.replace(/-/g, '')}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.events ?? []).filter(event => {
      // Only games that have not started. A pick on a game already in progress
      // or final is unbettable, and feeding them to the model poisons the whole
      // slate: asked to find an edge in a list of finished games it reasonably
      // returns nothing, and one late run empties the entire board.
      //
      // Cron normally fires well before first pitch so this changes nothing on
      // a normal day. It matters for late or manual runs, and it is why a
      // 23:20 UTC run on 2026-09-22 produced zero picks from a 15-game slate.
      const state = event.status?.type?.state;
      if (state && state !== 'pre') return false;
      // Postponed games keep state 'pre' on some feeds — drop them explicitly.
      if (event.status?.type?.description === 'Postponed') return false;
      const kickoff = Date.parse(event.date ?? '');
      return Number.isNaN(kickoff) ? true : kickoff > Date.now();
    }).map(event => {
      const comps = event.competitions?.[0]?.competitors ?? [];
      const away = comps.find(c => c.homeAway === 'away');
      const home = comps.find(c => c.homeAway === 'home');
      return {
        awayTeam: away?.team?.abbreviation ?? '',
        awayName: away?.team?.displayName ?? '',
        awayRecord: away?.records?.[0]?.summary ?? '',
        homeTeam: home?.team?.abbreviation ?? '',
        homeName: home?.team?.displayName ?? '',
        homeRecord: home?.records?.[0]?.summary ?? '',
        // ISO kickoff. Needed so the app can refuse to let anyone tail a pick
        // after its game has started — without it there is no way to tell.
        startTime: event.date ?? null,
      };
    });
  } catch { return []; }
}

// ─── The Odds API ──────────────────────────────────────────────────────────
async function fetchOddsForSport(sport, dateStr) {
  const sportKey = ODDS_SPORT_KEY[sport];
  if (!sportKey) return {};
  const url = [
    `https://api.the-odds-api.com/v4/sports/${sportKey}/odds`,
    `?apiKey=${ODDS_API_KEY}`,
    `&regions=us&markets=h2h,spreads,totals&oddsFormat=american`,
    `&bookmakers=draftkings,fanduel,betmgm,williamhill_us,espnbet`,
  ].join('');
  try {
    const res = await fetch(url);
    // Log remaining credits. Nothing read these headers before, which is why
    // the key has silently emptied this pipeline three times — the board just
    // goes quiet. A full run costs 3 credits per sport, so ~24/day.
    const remaining = Number(res.headers.get('x-requests-remaining'));
    if (Number.isFinite(remaining)) {
      const used = res.headers.get('x-requests-used') ?? '?';
      const line = `  [odds-quota] ${remaining} remaining (used ${used}) after ${sport}`;
      if (remaining < 2000) console.error(`${line}  <-- LOW`);
      else console.log(line);
    }
    if (!res.ok) {
      const err = await res.text();
      console.error(`  Odds API error for ${sport}: ${res.status} ${err.slice(0, 200)}`);
      // An exhausted monthly allowance looks identical to any other failure if
      // we just return {} — and that silently produced an EMPTY Picks tab for
      // weeks in June 2026, then again on 2026-08-28. Flag it so the caller can
      // fall back instead of shipping nothing.
      oddsUnavailable = true;
      return {};
    }
    const games = await res.json();
    if (!Array.isArray(games)) {
      console.error(`  Odds API unexpected response for ${sport}:`, JSON.stringify(games).slice(0, 200));
      oddsUnavailable = true;
      return {};
    }

    const nextDay = new Date(dateStr + 'T12:00:00Z');
    nextDay.setDate(nextDay.getDate() + 1);
    const tomorrowStr = nextDay.toISOString().slice(0, 10);

    const oddsMap = {};
    for (const game of games) {
      const gameDate = game.commence_time?.slice(0, 10);
      if (gameDate !== dateStr && gameDate !== tomorrowStr) continue;

      let bestSpread = null, bestTotal = null, bestML = null;
      for (const bm of (game.bookmakers ?? [])) {
        for (const mkt of (bm.markets ?? [])) {
          if (mkt.key === 'spreads' && !bestSpread) {
            const away = mkt.outcomes.find(o => o.name === game.away_team);
            const home = mkt.outcomes.find(o => o.name === game.home_team);
            if (away && home) bestSpread = { awayPoint: away.point, awayOdds: away.price, homePoint: home.point, homeOdds: home.price };
          }
          if (mkt.key === 'totals' && !bestTotal) {
            const over = mkt.outcomes.find(o => o.name === 'Over');
            const under = mkt.outcomes.find(o => o.name === 'Under');
            if (over && under) bestTotal = { point: over.point, overOdds: over.price, underOdds: under.price };
          }
          if (mkt.key === 'h2h' && !bestML) {
            const away = mkt.outcomes.find(o => o.name === game.away_team);
            const home = mkt.outcomes.find(o => o.name === game.home_team);
            if (away && home) bestML = { awayOdds: away.price, homeOdds: home.price };
          }
        }
      }
      oddsMap[`${game.away_team}|||${game.home_team}`] = { awayTeam: game.away_team, homeTeam: game.home_team, bestSpread, bestTotal, bestML };
    }
    return oddsMap;
  } catch (e) {
    console.error(`  Odds API error for ${sport}:`, e.message);
    oddsUnavailable = true;
    return {};
  }
}

function fmt(n) { return n == null ? '?' : n > 0 ? `+${n}` : `${n}`; }

function matchOdds(espnGame, oddsMap) {
  for (const oddsGame of Object.values(oddsMap)) {
    const awayMatch = oddsGame.awayTeam.toLowerCase().includes(espnGame.awayName.split(' ').pop().toLowerCase()) ||
                      espnGame.awayName.toLowerCase().includes(oddsGame.awayTeam.split(' ').pop().toLowerCase());
    const homeMatch = oddsGame.homeTeam.toLowerCase().includes(espnGame.homeName.split(' ').pop().toLowerCase()) ||
                      espnGame.homeName.toLowerCase().includes(oddsGame.homeTeam.split(' ').pop().toLowerCase());
    if (awayMatch && homeMatch) return oddsGame;
  }
  return null;
}

// ─── Build structured game context (ESPN + Odds API, no Perplexity) ────────
async function buildContext(sport, dateStr) {
  const [games, oddsMap] = await Promise.all([
    fetchEspnGames(sport, dateStr),
    fetchOddsForSport(sport, dateStr),
  ]);

  const hasOdds = Object.keys(oddsMap).length > 0;

  // ESPN is the authority on what is actually on today's slate. The Odds API
  // returns a lookahead window, so it lists fixtures that are days away — on
  // 2026-09-23 it offered a Thursday NCAAF game while ESPN had no college
  // football at all, and three picks were published for a game that was not
  // being played. Those picks also carried no kickoff time, because startTime
  // comes from ESPN, which means the app could not tell they had started and
  // would have let users tail them after the fact.
  //
  // No ESPN fixtures for today means no board for that sport today, whatever
  // odds happen to be on offer.
  if (games.length === 0) return { hasGames: false, structuredContext: '', games: [], verifiedLines: true };

  // ESPN still knows the fixtures even when the Odds API is unavailable, so we
  // can still publish picks — Gemini just has to source the lines itself.
  const verifiedLines = hasOdds;

  const fullList = games.length > 0 ? games : Object.values(oddsMap).map(o => ({
    awayTeam: '', awayName: o.awayTeam, awayRecord: '',
    homeTeam: '', homeName: o.homeTeam, homeRecord: '',
  }));
  const gameList = capSlate(sport, fullList, oddsMap, games.length > 0);

  const lines = [verifiedLines
    ? `=== ${sport} Verified Lines (${dateStr}) ===`
    : `=== ${sport} Schedule (${dateStr}) — NO VERIFIED LINES AVAILABLE ===`];
  for (const g of gameList) {
    const odds = games.length > 0 ? matchOdds(g, oddsMap) : Object.values(oddsMap).find(o => o.awayTeam === g.awayName);
    lines.push(`\n${g.awayName || '?'} (${g.awayRecord}) @ ${g.homeName || '?'} (${g.homeRecord})`);
    if (odds?.bestSpread) lines.push(`  Spread: ${g.awayName} ${odds.bestSpread.awayPoint > 0 ? '+' : ''}${odds.bestSpread.awayPoint} (${fmt(odds.bestSpread.awayOdds)}) | ${g.homeName} ${odds.bestSpread.homePoint > 0 ? '+' : ''}${odds.bestSpread.homePoint} (${fmt(odds.bestSpread.homeOdds)})`);
    if (odds?.bestTotal) lines.push(`  Total: O/U ${odds.bestTotal.point} — Over (${fmt(odds.bestTotal.overOdds)}) / Under (${fmt(odds.bestTotal.underOdds)})`);
    if (odds?.bestML)    lines.push(`  Moneyline: ${g.awayName} (${fmt(odds.bestML.awayOdds)}) / ${g.homeName} (${fmt(odds.bestML.homeOdds)})`);
    if (!odds)           lines.push(verifiedLines
      ? `  Lines: not yet available`
      : `  Lines: NOT PROVIDED — find the current line by web search.`);
  }

  console.log(`  ESPN games: ${games.length}, Odds games: ${Object.keys(oddsMap).length}` +
    (verifiedLines ? '' : '  [DEGRADED: no verified lines]'));
  return { hasGames: true, structuredContext: lines.join('\n'), games: gameList, verifiedLines };
}

// Robustly pull the {"picks":[...]} object out of Gemini's text, even when the
// thinking model leaks a reasoning preamble before/around the JSON.
function tryParsePicks(raw) {
  // Gemini sometimes emits a literal `tool_code print(google_search.search(...))`
  // block — the model writing out a search call as text rather than performing
  // it. There is no JSON anywhere in that response, and the substring scan below
  // can still find braces inside the query strings and parse something
  // meaningless. Reject it outright so the attempt is retried.
  if (/^\s*tool_code\b/i.test(raw)) return null;

  // 1. Direct parse (clean JSON or already-stripped fences)
  try { const p = JSON.parse(raw); if (p && Array.isArray(p.picks)) return p; } catch { }
  // 2. Extract the substring from the first "{" to the last "}" and parse that
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { const p = JSON.parse(raw.slice(start, end + 1)); if (p && Array.isArray(p.picks)) return p; } catch { }
  }
  return null;
}

// ─── Gemini picks (Google Search grounding replaces Perplexity) ────────────
// Props are only worth generating if they can be auto-graded later. Build the
// allowed stat-term list straight from SPORT_PROP_STATS so the prompt can never
// drift from what the grader understands.
function buildPropFormatHint(sport) {
  const stats = SPORT_PROP_STATS[sport];
  if (!stats) return '   Do NOT include player props for this sport — they cannot be auto-graded.';
  const terms = [...new Set(Object.keys(stats))].sort();
  return `   Format the pick string EXACTLY as "Player Name Over|Under X.X Stat" — e.g. "Player Name Over 249.5 Passing Yards".
   The stat MUST be one of these exact terms, or the pick cannot be graded: ${terms.join(', ')}.`;
}

async function getPicksForSport(sport, dateStr) {
  const { hasGames, structuredContext, games, verifiedLines } = await buildContext(sport, dateStr);

  if (!hasGames) {
    console.log(`  No games/events found for ${sport} today — skipping`);
    return { picks: [], games: [] };
  }

  const propFormatHint = buildPropFormatHint(sport);

  const prompt = `You are a sharp sports betting analyst. Today is ${dateStr}.

Search the web for today's ${sport} games, including:
- Current injury reports and lineup news (OUT, Doubtful, Questionable, load management)
- Each team's recent form (last 10 games W/L, current streak, home/away splits)
- Head-to-head history (last 5 matchups — who won, who covered, over/under trends)
- Line movement (opening line vs current — where is sharp money going?)
- Situational factors (back-to-backs, rest days, travel, playoff implications, revenge games)

Then generate the top 5 high-confidence ${sport} picks for today using the ${verifiedLines ? 'verified lines' : 'schedule'} below.

--- ${verifiedLines ? 'VERIFIED LINES (ESPN + The Odds API)' : 'SCHEDULE (ESPN) — LINES NOT PROVIDED'} ---
${structuredContext}

---

INSTRUCTIONS:

${verifiedLines
  ? '1. USE EXACT LINES: Use only the spreads, totals, and moneylines from the verified data above. Do not invent or estimate lines. Skip any game with no verified lines.'
  : `1. LINES ARE NOT PROVIDED today. The fixtures above are real and confirmed, but you must find the current line for every pick yourself via web search. Name the sportsbook you saw each line at inside the rationale. If you cannot confirm a current line for a game, skip that game — never estimate or invent a number.`}

2. INJURY AUTHORITY: Your web search is the source of truth for injuries. If a player is reported as OUT, injured, questionable, or on load management — do not build any pick around that player being active. Late scratches appear in news before official reports.

3. BET TYPE WEIGHTING: Prefer totals (over/under). Across 5 picks, aim for at
   least 3 totals, and include AT MOST 1 moneyline. Spreads fill the rest.
   Moneylines are the weakest bet type in this system's graded record — pick one
   only when the edge is clearly stronger than any available total or spread.

4. QUALITY OVER QUANTITY: Only pick games where your research reveals a genuine edge. Skip a game if there is no real edge.

5. PLAYER PROPS: If you include a player prop, you MUST confirm via search that the player is active and on the team playing in that game today. The propTeam field must match one of the two teams in the game field exactly.
${propFormatHint}

6. RATIONALE: 4–5 sentences per pick.${verifiedLines ? '' : ' Begin every rationale with "Line sourced from web search — verify before betting." '} Cite specific data from your search: injured players and their impact, recent form, h2h trend, line movement signal, and what needs to happen for the pick to hit.

7. CONFIDENCE: Be honest — do not mark everything "high". Use these definitions strictly:
   - "high": 3 or more independent factors align (e.g. injury advantage + line movement + strong h2h trend). You would bet this yourself.
   - "medium": 1–2 factors align, or there is meaningful uncertainty (key player questionable, line is flat, conflicting signals). Worth playing but not a slam dunk.
   Aim for a realistic mix — most slates should produce 2–3 high and 2–3 medium picks, not all high.

RESPONSE FORMAT: Respond with raw JSON only — no markdown, no code fences, no explanation. Structure:
{"picks":[{"game":"Away Team vs Home Team","betType":"spread|total|moneyline|prop","pick":"...","odds":"...","confidence":"high|medium","rationale":"...","propPlayer":"(prop only)","propTeam":"(prop only)"}]}

If ${sport} has no games today, return {"picks": []}.`;

  const body = {
    system_instruction: {
      parts: [{ text: `You are a sharp sports betting analyst with access to live web search. Use search to find current injuries, lineup news, recent form, h2h history, and line movement for today's ${sport} games. Use exact lines from the verified data provided — never estimate spreads, totals, or moneylines. Produce 5 high-confidence picks with 4–5 sentence rationales citing specific searched data. Weight the board toward totals (over/under) — at least 3 of 5 — and include at most one moneyline; moneylines have the weakest graded record in this system. For any player prop: confirm via search that the player is active and on one of the two teams in the game — propTeam must match exactly. If search reports a player as OUT, injured, or questionable, do not pick that player under any circumstances. Always respond with raw JSON only — no markdown, no code fences, no prose outside the JSON object.` }],
    },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    tools: [{ googleSearch: {} }],
  };

  // Gemini Flash is a thinking model and occasionally emits a reasoning
  // narrative instead of (or wrapped around) the JSON. Retry a few times —
  // this only re-calls Gemini, so it costs no extra Odds API quota.
  //
  // 4 rather than 3 because the first grounded call of a run reliably comes
  // back with no content parts and is spent before any real attempt happens.
  const MAX_ATTEMPTS = 4;
  let parsed = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetch(GEMINI_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      });
    } catch (e) {
      console.error(`  Gemini request failed for ${sport} (attempt ${attempt}/${MAX_ATTEMPTS}): ${e.message}`);
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      // Overload and rate limits pass; anything else (bad key, no credit) won't.
      if (res.status === 429 || res.status >= 500) {
        console.error(`  Gemini ${res.status} for ${sport} (attempt ${attempt}/${MAX_ATTEMPTS}) — retrying`);
        await new Promise((r) => setTimeout(r, 5000 * attempt));
        continue;
      }
      throw new Error(`Gemini error for ${sport}: ${res.status} ${text}`);
    }

    const { text: rawText, sources, queries, finishReason, usage } = readGemini(await res.json());

    // A candidate with NO content parts means the model produced nothing at all
    // — not that it considered the slate and found no bets.
    //
    // Measured 2026-09-23: the first grounded call of a run returns
    // finishReason=STOP, parts=0, and totalTokenCount === promptTokenCount (no
    // thinking, no tool use, no safety block) every single time; the next call
    // with the identical body succeeds. This previously read as
    // `?? '{"picks":[]}'`, which manufactured an empty board out of a response
    // that never happened, and MLB — the biggest slate of the day — silently
    // published zero picks two days running.
    //
    // Never substitute a default for a missing response. Retry instead.
    if (!rawText.trim()) {
      console.error(`  Empty Gemini response for ${sport} (attempt ${attempt}/${MAX_ATTEMPTS}, finishReason=${finishReason}) — retrying`);
      continue;
    }

    // Strip markdown code fences if Gemini wraps the JSON anyway
    const raw = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
    console.log(`  Attempt ${attempt}/${MAX_ATTEMPTS} — Search sources: ${sources}, queries: ${queries}, tokens: ${usage.promptTokenCount}+${(usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0)} | Raw (first 300): ${raw.slice(0, 300)}`);

    // The rationales claim to cite searched injuries, form and line movement. If
    // nothing was searched they are invented, so an unsearched answer is a failed
    // attempt — and if no attempt searches, the sport is left off the board.
    if (sources === 0 && queries === 0) {
      console.error(`  ${sport} answer was not searched (attempt ${attempt}/${MAX_ATTEMPTS}) — rejecting`);
      continue;
    }

    const candidate = tryParsePicks(raw);

    // An empty array is a failed attempt, not an answer.
    //
    // On 2026-09-22 attempt 1 returned literal `tool_code print(google_search…)`
    // text — the model narrating a search instead of running one — and attempt 2
    // then returned {"picks":[]}, which the loop accepted and stopped on. The
    // board published empty. The empty array is a symptom of the same confusion
    // as the botched attempt before it, not a considered "no good bets today":
    // there were 16 MLB games with odds on the slate.
    //
    // Retrying costs another Gemini call and no Odds API quota. If every attempt
    // comes back empty we accept it, so a genuinely thin slate still works.
    if (candidate && (candidate.picks?.length ?? 0) === 0 && attempt < MAX_ATTEMPTS) {
      console.error(`  Empty picks array for ${sport} (attempt ${attempt}/${MAX_ATTEMPTS}) — retrying`);
      parsed = candidate;
      continue;
    }

    if (candidate) { parsed = candidate; break; }
    console.error(`  Failed to parse picks JSON for ${sport} (attempt ${attempt}/${MAX_ATTEMPTS})`);
  }

  if (!parsed) {
    console.error(`No usable, searched picks for ${sport} after ${MAX_ATTEMPTS} attempts — skipping`);
    return { picks: [], games };
  }

  {
    let picks = parsed.picks ?? [];

    // Drop heavy moneyline favourites
    picks = picks.filter(p => {
      if (p.betType === 'moneyline') return parseInt(p.odds ?? '0') > -401;
      return true;
    });

    // Never publish both sides of the same market on the same game.
    //
    // On 2026-09-23 a one-match MLS slate produced "Under 3.5" and "Over 3.5"
    // on the same fixture, both marked high confidence. They cannot both win,
    // so as a pair they carry no information and read as broken.
    //
    // Totals were guarded first, but the same thing happens on spreads: on
    // 2026-10-21 the board carried "Buffalo Sabres -1.5" and "Philadelphia
    // Flyers +1.5" on the same game — opposite sides of one line, one of them
    // guaranteed to lose. Moneylines have the same failure mode (both teams to
    // win), and MAX_MONEYLINES below only catches it board-wide, not per game.
    //
    // So key on the game plus the market, not the line. Two totals on one game
    // at different numbers (Over 44.5 and Under 47.5) are not contradictory in
    // principle, but they are both noise and the model never means them — the
    // stricter rule is the right one. Keep the first, drop the rest.
    {
      const seenMarkets = new Set();
      picks = picks.filter(p => {
        if (!['total', 'spread', 'moneyline'].includes(p.betType)) return true;
        const key = `${p.game}|${p.betType}`;
        if (seenMarkets.has(key)) {
          console.log(`  dropped contradictory ${p.betType} on ${p.game}: ${p.pick}`);
          return false;
        }
        seenMarkets.add(key);
        return true;
      });
    }

    // Cap moneylines at one per board.
    //
    // Measured over the first 243 graded picks (2026-09-16), bet type was the
    // only split that discriminated meaningfully:
    //     totals      42W-23L   64.6%
    //     spreads     39W-39L   50.0%
    //     moneylines  43W-50L   46.2%
    // Breakeven at -110 is 52.4%, so moneylines were actively losing while
    // totals cleared it comfortably. Confidence barely separated anything
    // (high 53.5% vs medium 50.9%), so the label is not a usable filter.
    //
    // The prompt asks for this weighting too, but prompts drift — this is the
    // guarantee. Keep the highest-confidence moneyline and drop the rest.
    // Caveat for whoever revisits: ~10 splits were tested, so some of the totals
    // edge may be selection. Re-run the archive analysis before leaning harder.
    const MAX_MONEYLINES = 1;
    const mls = picks.filter(p => p.betType === 'moneyline');
    if (mls.length > MAX_MONEYLINES) {
      const rank = c => (c === 'high' ? 0 : 1);
      const keep = new Set(
        [...mls].sort((a, b) => rank(a.confidence) - rank(b.confidence))
                .slice(0, MAX_MONEYLINES)
      );
      const before = picks.length;
      picks = picks.filter(p => p.betType !== 'moneyline' || keep.has(p));
      console.log(`  ${sport}: capped moneylines ${mls.length} -> ${MAX_MONEYLINES} (dropped ${before - picks.length})`);
    }

    // Sanity-check totals — Gemini occasionally hallucinates a soccer-style total
    // (e.g. "Over 2.5") on an MLB game when its Google Search hits a different market.
    // Drop totals that fall outside the realistic range for the sport.
    const TOTAL_RANGES = {
      NBA:      [180, 260],
      NCAAB:    [110, 180],
      NHL:      [3.5, 8.5],
      MLB:      [5,   14],
      NFL:      [30,  60],
      MLS:      [1.5, 5.5],
      UCL:      [1.5, 5.5],
      UEL:      [1.5, 5.5],
      WORLDCUP: [1.5, 5.5],
    };
    picks = picks.filter(p => {
      if (p.betType !== 'total') return true;
      const range = TOTAL_RANGES[sport];
      if (!range) return true;
      const m = (p.pick ?? '').match(/^(?:Over|Under)\s+([\d.]+)/i);
      if (!m) return true;
      const line = parseFloat(m[1]);
      if (line >= range[0] && line <= range[1]) return true;
      console.log(`  ✗ Dropping implausible ${sport} total: "${p.pick}" (line ${line} outside ${range[0]}–${range[1]})`);
      return false;
    });

    // Enforce realistic confidence distribution — Gemini marks everything high by default.
    // Downgrade to medium if: ML dogs longer than +200, flat totals (±115), lower-priority
    // picks (4 & 5), or NBA spreads (historically 45% win rate — not a reliable edge).
    picks = picks.map((p, i) => {
      if (p.confidence === 'medium') return p; // respect explicit medium
      const oddsNum = parseInt(p.odds ?? '0');
      const isLongDog       = p.betType === 'moneyline' && oddsNum > 200;
      const isFlatTotal     = p.betType === 'total' && Math.abs(oddsNum) <= 115;
      const isLowerPriority = i >= 3;
      const isNBASpread     = sport === 'NBA' && p.betType === 'spread';
      if (isLongDog || isFlatTotal || isLowerPriority || isNBASpread) {
        return { ...p, confidence: 'medium' };
      }
      return p;
    });

    // Hard validate props: propTeam last word must match a team in the game field
    picks = picks.filter(p => {
      if (p.betType !== 'prop') return true;
      const team = (p.propTeam ?? '').trim();
      if (!team) return true;
      const normalized = (p.game ?? '').replace(/ vs\. /gi, ' vs ');
      const parts = normalized.includes(' vs ') ? normalized.split(' vs ') : normalized.split(' @ ');
      if (parts.length !== 2) return true;
      const teamKeys = [
        parts[0].trim().toLowerCase().split(/\s+/).pop(),
        parts[1].trim().toLowerCase().split(/\s+/).pop(),
      ];
      const propKey = team.toLowerCase().split(/\s+/).pop();
      if (!teamKeys.includes(propKey)) {
        console.log(`  ✗ Dropping prop — "${team}" not in game "${p.game}" (player: ${p.propPlayer ?? p.pick})`);
        return false;
      }
      return true;
    });

    return { picks, games };
  }
}

// ─── Player prop grading ──────────────────────────────────────────────────
// Per-sport prop-name → ESPN stat key. Values can be:
//   - a string ('PTS')                      one column, any stat group
//   - an array of strings (['G','A'])       sum of columns within one group
//   - an object { group, key, part }        column scoped to a named stat group
//   - an array of objects                   sum across groups (missing = 0)
// ESPN exposes the stat key as `names` (NBA/MLB) or `labels` (NHL/NFL).
//
// NFL MUST use the object form: `YDS`, `TD` and `LONG` appear in the passing,
// rushing, receiving, interceptions and return groups alike, so an unscoped
// lookup grades a receiving prop off whichever group the player appears in
// first. `part` splits fractional cells — passing "C/ATT" is "9/15", kicking
// "FG" is "2/3".
const SPORT_PROP_STATS = {
  NBA: {
    'points': 'PTS', 'point': 'PTS',
    'rebounds': 'REB', 'rebound': 'REB',
    'assists': 'AST', 'assist': 'AST',
    'steals': 'STL', 'steal': 'STL',
    'blocks': 'BLK', 'block': 'BLK',
    'three pointers': '3PT', 'three-pointers': '3PT',
    'three pointers made': '3PT', 'three-pointers made': '3PT',
    'threes': '3PT', 'threes made': '3PT', '3-pointers made': '3PT',
    'turnovers': 'TO', 'turnover': 'TO',
  },
  NHL: {
    'goals': 'G', 'goal': 'G',
    'assists': 'A', 'assist': 'A',
    'points': ['G', 'A'], 'point': ['G', 'A'],
    'shots': 'S', 'shot': 'S',
    'shots on goal': 'SOG', 'sog': 'SOG',
    'saves': 'SV', 'save': 'SV',
    'hits': 'HT', 'hit': 'HT',
    'blocked shots': 'BS', 'blocks': 'BS', 'block': 'BS',
    'penalty minutes': 'PIM', 'pim': 'PIM',
  },
  MLB: {
    'hits': 'H', 'hit': 'H',
    'home runs': 'HR', 'home run': 'HR',
    'rbis': 'RBI', 'rbi': 'RBI', 'runs batted in': 'RBI',
    'strikeouts': 'K', 'strikeout': 'K',
    'walks': 'BB', 'walk': 'BB',
    'runs': 'R', 'run': 'R',
    'earned runs': 'ER',
  },
  NFL: {
    // passing
    'passing yards': { group: 'passing', key: 'YDS' },
    'pass yards': { group: 'passing', key: 'YDS' },
    'passing yds': { group: 'passing', key: 'YDS' },
    'pass yds': { group: 'passing', key: 'YDS' },
    'passing touchdowns': { group: 'passing', key: 'TD' },
    'passing tds': { group: 'passing', key: 'TD' },
    'passing td': { group: 'passing', key: 'TD' },
    'pass tds': { group: 'passing', key: 'TD' },
    'completions': { group: 'passing', key: 'C/ATT', part: 0 },
    'pass completions': { group: 'passing', key: 'C/ATT', part: 0 },
    'pass attempts': { group: 'passing', key: 'C/ATT', part: 1 },
    'passing attempts': { group: 'passing', key: 'C/ATT', part: 1 },
    // Interception props are almost always "QB throws an INT", not a defensive pick.
    'interceptions': { group: 'passing', key: 'INT' },
    'interceptions thrown': { group: 'passing', key: 'INT' },
    'ints': { group: 'passing', key: 'INT' },

    // rushing
    'rushing yards': { group: 'rushing', key: 'YDS' },
    'rush yards': { group: 'rushing', key: 'YDS' },
    'rushing yds': { group: 'rushing', key: 'YDS' },
    'rush yds': { group: 'rushing', key: 'YDS' },
    'rushing attempts': { group: 'rushing', key: 'CAR' },
    'rush attempts': { group: 'rushing', key: 'CAR' },
    'carries': { group: 'rushing', key: 'CAR' },
    'rushing touchdowns': { group: 'rushing', key: 'TD' },
    'rushing tds': { group: 'rushing', key: 'TD' },

    // receiving
    'receiving yards': { group: 'receiving', key: 'YDS' },
    'rec yards': { group: 'receiving', key: 'YDS' },
    'receiving yds': { group: 'receiving', key: 'YDS' },
    'receptions': { group: 'receiving', key: 'REC' },
    'reception': { group: 'receiving', key: 'REC' },
    'catches': { group: 'receiving', key: 'REC' },
    'targets': { group: 'receiving', key: 'TGTS' },
    'receiving touchdowns': { group: 'receiving', key: 'TD' },
    'receiving tds': { group: 'receiving', key: 'TD' },

    // combos — a player with no line in one group counts 0 there
    'rushing + receiving yards': [{ group: 'rushing', key: 'YDS' }, { group: 'receiving', key: 'YDS' }],
    'rush + rec yards': [{ group: 'rushing', key: 'YDS' }, { group: 'receiving', key: 'YDS' }],
    'rushing and receiving yards': [{ group: 'rushing', key: 'YDS' }, { group: 'receiving', key: 'YDS' }],
    'scrimmage yards': [{ group: 'rushing', key: 'YDS' }, { group: 'receiving', key: 'YDS' }],
    'yards from scrimmage': [{ group: 'rushing', key: 'YDS' }, { group: 'receiving', key: 'YDS' }],

    // defense
    'tackles': { group: 'defensive', key: 'TOT' },
    'total tackles': { group: 'defensive', key: 'TOT' },
    'tackles + assists': { group: 'defensive', key: 'TOT' },
    'tackles and assists': { group: 'defensive', key: 'TOT' },
    'solo tackles': { group: 'defensive', key: 'SOLO' },
    'sacks': { group: 'defensive', key: 'SACKS' },
    'passes defended': { group: 'defensive', key: 'PD' },
    'pass deflections': { group: 'defensive', key: 'PD' },

    // kicking
    'kicking points': { group: 'kicking', key: 'PTS' },
    'field goals made': { group: 'kicking', key: 'FG', part: 0 },
    'field goals': { group: 'kicking', key: 'FG', part: 0 },
    'extra points made': { group: 'kicking', key: 'XP', part: 0 },
  },
};

// Back-compat union for cases that don't know the sport (e.g. legacy NBA playerProps grader)
const PROP_STAT_KEYS = {
  ...SPORT_PROP_STATS.NBA,
  ...SPORT_PROP_STATS.MLB,
  // NHL keys that don't conflict with NBA/MLB
  'shots on goal': 'SOG', 'sog': 'SOG',
  'saves': 'SV', 'save': 'SV',
  'goals': 'G', 'goal': 'G',
};

function playerNameMatches(espnName, pickName) {
  const a = (espnName ?? '').toLowerCase().trim();
  const b = (pickName ?? '').toLowerCase().trim();
  if (a === b) return true;
  const aParts = a.split(/\s+/);
  const bParts = b.split(/\s+/);
  const aLast = aParts[aParts.length - 1];
  const bLast = bParts[bParts.length - 1];
  if (aLast !== bLast) return false;
  return aParts[0][0] === bParts[0][0];
}

function isScopedSpec(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// Reads one group-scoped column (NFL). Returns null when the player has no
// line in that stat group — e.g. an RB with zero catches is simply absent
// from the receiving group.
function readScopedStat(summaryData, playerName, spec) {
  for (const teamData of (summaryData.boxscore?.players ?? [])) {
    for (const statGroup of (teamData.statistics ?? [])) {
      if (spec.group && statGroup.name !== spec.group) continue;
      const cols = statGroup.names ?? statGroup.labels ?? [];
      const idx = cols.indexOf(spec.key);
      if (idx === -1) continue;

      const athlete = (statGroup.athletes ?? []).find(a =>
        playerNameMatches(a.athlete?.displayName, playerName) ||
        playerNameMatches(a.athlete?.shortName, playerName)
      );
      if (!athlete) continue;

      const raw = athlete.stats?.[idx] ?? '';
      // Fractional cells: passing "C/ATT" = "9/15", kicking "FG" = "2/3".
      const cell = spec.part !== undefined ? String(raw).split('/')[spec.part] : raw;
      const value = parseFloat(cell);
      if (isNaN(value)) continue;
      // Show the graded number, keeping the raw cell as context ("15 of 9/15").
      const display = spec.part !== undefined ? `${value} of ${raw}` : String(raw);
      return { value, display };
    }
  }
  return null;
}

function findPlayerStat(summaryData, playerName, statKey) {
  // Group-scoped descriptors (NFL) resolve per spec and sum across groups.
  if (isScopedSpec(statKey) || (Array.isArray(statKey) && statKey.some(isScopedSpec))) {
    const specs = Array.isArray(statKey) ? statKey : [statKey];
    const found = specs.map(s => readScopedStat(summaryData, playerName, s));
    // A multi-group combo (scrimmage yards) counts a missing group as 0, but
    // at least one group must have produced a line or the player didn't play.
    if (found.every(f => f === null)) return null;
    if (specs.length === 1 && found[0] === null) return null;

    const total = found.reduce((sum, f) => sum + (f?.value ?? 0), 0);
    const display = specs.length === 1
      ? found[0].display
      : found.map(f => f?.value ?? 0).join('+') + `=${total}`;
    return { value: total, display };
  }

  const teams = summaryData.boxscore?.players ?? [];
  // statKey may be a single string (e.g. 'PTS') or an array of stats to sum (e.g. ['G','A'] for NHL points)
  const keys = Array.isArray(statKey) ? statKey : [statKey];

  for (const teamData of teams) {
    for (const statGroup of (teamData.statistics ?? [])) {
      // ESPN uses `names` for NBA/MLB and `labels` for NHL. Fall back through both.
      const cols = statGroup.names ?? statGroup.labels ?? [];
      const indices = keys.map(k => cols.indexOf(k));
      if (indices.some(i => i === -1)) continue;

      const athlete = (statGroup.athletes ?? []).find(a =>
        playerNameMatches(a.athlete?.displayName, playerName) ||
        playerNameMatches(a.athlete?.shortName, playerName)
      );
      if (!athlete) continue;

      const rawValues = indices.map(i => athlete.stats?.[i] ?? '');
      const numericValues = rawValues.map(parseFloat);
      if (numericValues.some(isNaN)) continue;

      const total = numericValues.reduce((a, b) => a + b, 0);
      const display = rawValues.length === 1 ? rawValues[0] : numericValues.join('+') + `=${total}`;
      return { value: total, display };
    }
  }
  return null;
}

async function gradePropPick(pick, event, sport) {
  const espn = ESPN_MAP[sport];
  if (!espn) return { result: '?', score: '' };

  const m = pick.pick.trim().match(/^(.+?)\s+(Over|Under)\s+([\d.]+)\s+(.+)$/i);
  if (!m) return { result: '?', score: '' };

  const [, playerName, direction, lineStr, rawStat] = m;
  const line = parseFloat(lineStr);
  const dir = direction.toLowerCase();
  const sportStats = SPORT_PROP_STATS[sport] ?? PROP_STAT_KEYS;
  const statKey = sportStats[rawStat.toLowerCase().trim()];

  if (!statKey) {
    console.log(`  Prop stat not supported: "${rawStat}"`);
    return { result: '?', score: `${playerName}: "${rawStat}" not auto-gradeable` };
  }

  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/summary?event=${event.id}`
    );
    if (!res.ok) return { result: '?', score: '' };
    const data = await res.json();

    const found = findPlayerStat(data, playerName, statKey);
    if (!found) {
      console.log(`  Prop: player/stat not found in box score — ${playerName} ${statKey}`);
      return { result: '?', score: `${playerName}: not found in box score` };
    }

    const { value, display } = found;
    let result;
    if (value > line)      result = dir === 'over' ? 'W' : 'L';
    else if (value < line) result = dir === 'over' ? 'L' : 'W';
    else                   result = 'P';

    const score = `${playerName}: ${display} ${rawStat} (line ${lineStr})`;
    console.log(`  ${pick.pick}: ${result} (${score})`);
    return { result, score };
  } catch (e) {
    console.error(`  Prop grading error:`, e.message);
    return { result: '?', score: '' };
  }
}

// ─── Results grading ──────────────────────────────────────────────────────
function lastWord(s) {
  return (s ?? '').trim().toLowerCase().split(/\s+/).pop() ?? '';
}

function findMatchingEvent(gameName, events) {
  const normalized = gameName.replace(/ vs\. /gi, ' vs ');
  const parts = normalized.includes(' vs ') ? normalized.split(' vs ') : normalized.split(' @ ');
  if (parts.length !== 2) return null;
  const awayKey = lastWord(parts[0].trim());
  const homeKey = lastWord(parts[1].trim());
  for (const event of events) {
    const comps = event.competitions?.[0]?.competitors ?? [];
    const homeComp = comps.find(c => c.homeAway === 'home');
    const awayComp = comps.find(c => c.homeAway === 'away');
    if (!homeComp || !awayComp) continue;
    const hKey = lastWord(homeComp.team?.displayName ?? '');
    const aKey = lastWord(awayComp.team?.displayName ?? '');
    if (aKey === awayKey && hKey === homeKey) return event;
    if (aKey === homeKey && hKey === awayKey) return event;
  }
  return null;
}

function gradeOnePick(pick, event) {
  const comps = event.competitions?.[0]?.competitors ?? [];
  const homeComp = comps.find(c => c.homeAway === 'home');
  const awayComp = comps.find(c => c.homeAway === 'away');
  if (!homeComp || !awayComp) return { result: '?', score: '' };

  const homeScore = parseFloat(homeComp.score ?? '0');
  const awayScore = parseFloat(awayComp.score ?? '0');
  const homeName = homeComp.team?.displayName ?? '';
  const awayName = awayComp.team?.displayName ?? '';
  const scoreStr = `${awayName} ${awayScore}, ${homeName} ${homeScore}`;

  const text = pick.pick.trim();
  let result = '?';

  if (pick.betType === 'total') {
    const m = text.match(/^(Over|Under)\s+([\d.]+)/i);
    if (m) {
      const line = parseFloat(m[2]);
      const total = homeScore + awayScore;
      if (total === line) result = 'P';
      else result = m[1].toLowerCase() === 'over' ? (total > line ? 'W' : 'L') : (total < line ? 'W' : 'L');
    }
  } else if (pick.betType === 'moneyline') {
    const cleanText = text
      .replace(/\s+ML$/i, '')
      .replace(/\s+\([+-]?\d+\)$/, '')
      .replace(/\s+[+-]\d+$/, '')
      .trim();
    const pickedKey = lastWord(cleanText);
    const homeWon = homeScore > awayScore;
    const awayWon = awayScore > homeScore;
    if (lastWord(homeName) === pickedKey)      result = homeWon ? 'W' : 'L';
    else if (lastWord(awayName) === pickedKey) result = awayWon ? 'W' : 'L';
  } else if (pick.betType === 'spread') {
    const cleanText = text
      .replace(/\s+\([+-]?\d+\)$/, '')
      .trim();
    const m = cleanText.match(/^(.+?)\s+([+-][\d.]+)$/);
    if (m) {
      const pickedKey = lastWord(m[1].trim());
      const spread = parseFloat(m[2]);
      let pickedScore, opposingScore;
      if (lastWord(homeName) === pickedKey)      { pickedScore = homeScore; opposingScore = awayScore; }
      else if (lastWord(awayName) === pickedKey) { pickedScore = awayScore; opposingScore = homeScore; }
      if (pickedScore !== undefined) {
        const margin = pickedScore - opposingScore + spread;
        if (margin > 0)      result = 'W';
        else if (margin === 0) result = 'P';
        else                 result = 'L';
      }
    }
  }

  return { result, score: scoreStr };
}

function findMatchingUFCFight(gameName, events) {
  const norm = (gameName ?? '').replace(/ vs\. /gi, ' vs ').replace(/ @ /g, ' vs ').toLowerCase();
  const parts = norm.split(' vs ');
  if (parts.length !== 2) return null;
  const aKey = lastWord(parts[0]);
  const bKey = lastWord(parts[1]);
  for (const ev of events) {
    for (const comp of ev.competitions ?? []) {
      const competitors = comp.competitors ?? [];
      if (competitors.length !== 2) continue;
      const names = competitors.map(c => (c.athlete?.displayName ?? '').toLowerCase());
      const lasts = names.map(lastWord);
      if (lasts.includes(aKey) && lasts.includes(bKey)) {
        return { comp, names };
      }
    }
  }
  return null;
}

function gradeUFCPick(pick, fight) {
  const { comp } = fight;
  const competitors = comp.competitors ?? [];
  const winner = competitors.find(c => c.winner === true);
  const winnerName = winner?.athlete?.displayName ?? '';
  const scoreStr = winner ? `${winnerName} won` : 'no winner';
  const text = pick.pick.trim();

  if (pick.betType === 'moneyline') {
    const cleanText = text
      .replace(/\s+ML$/i, '')
      .replace(/\s+\([+-]?\d+\)$/, '')
      .replace(/\s+[+-]\d+$/, '')
      .trim();
    if (!winner) return { result: '?', score: scoreStr };
    const pickedKey = lastWord(cleanText.toLowerCase());
    const winnerKey = lastWord(winnerName.toLowerCase());
    const result = pickedKey === winnerKey ? 'W' : 'L';
    return { result, score: scoreStr };
  }

  if (pick.betType === 'total') {
    const m = text.match(/^(Over|Under)\s+([\d.]+)/i);
    if (!m) return { result: '?', score: scoreStr };
    const line = parseFloat(m[2]);
    const period = comp.status?.period;
    if (typeof period !== 'number') return { result: '?', score: scoreStr };
    // UFC totals are rounds completed. A 3-round fight ending in R3 = 2.5+ rounds.
    // ESPN's `period` reports the round the fight ENDED in. We can't get the
    // exact time, so use the period as a conservative integer round count and
    // grade only when it's unambiguously over or under the line.
    if (period > line) return { result: 'W', score: `ended R${period}` };
    if (period < line) return { result: 'L', score: `ended R${period}` };
    return { result: '?', score: `ended R${period} (push-region)` };
  }

  return { result: '?', score: scoreStr };
}

async function gradePicksForDate(picksData) {
  const { date, sports } = picksData;
  const gradedSports = [];

  for (const sportData of sports) {
    const espn = ESPN_MAP[sportData.sport];
    if (!espn) {
      gradedSports.push({
        sport: sportData.sport,
        picks: sportData.picks.map(p => ({
          game: p.game, betType: p.betType, pick: p.pick, odds: p.odds, confidence: p.confidence,
          result: '?', score: '',
        })),
      });
      continue;
    }

    let events = [];
    try {
      const nextDate = new Date(date + 'T12:00:00Z');
      nextDate.setUTCDate(nextDate.getUTCDate() + 1);
      const nextDateStr = nextDate.toISOString().slice(0, 10).replace(/-/g, '');
      const [resA, resB] = await Promise.all([
        fetch(`https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/scoreboard?dates=${date.replace(/-/g, '')}`),
        fetch(`https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/scoreboard?dates=${nextDateStr}`),
      ]);
      const eventsA = resA.ok ? ((await resA.json()).events ?? []) : [];
      const eventsB = resB.ok ? ((await resB.json()).events ?? []) : [];
      const seen = new Set();
      for (const e of [...eventsA, ...eventsB]) {
        if (e.status?.type?.completed && !seen.has(e.id)) {
          seen.add(e.id);
          events.push(e);
        }
      }
      console.log(`  ${sportData.sport} grading: ${events.length} completed events (${eventsA.length} + ${eventsB.length} raw)`);
    } catch { /* graceful — picks get '?' */ }

    const isUFC = sportData.sport === 'UFC';

    const gradedPicks = await Promise.all(sportData.picks.map(async pick => {
      if (isUFC) {
        const fight = findMatchingUFCFight(pick.game, events);
        if (!fight) {
          console.log(`  No UFC fight match: ${pick.game}`);
          return { game: pick.game, betType: pick.betType, pick: pick.pick, odds: pick.odds, confidence: pick.confidence, result: '?', score: '' };
        }
        const { result, score } = gradeUFCPick(pick, fight);
        console.log(`  ${pick.pick}: ${result} (${score})`);
        return { game: pick.game, betType: pick.betType, pick: pick.pick, odds: pick.odds, confidence: pick.confidence, result, score };
      }

      const event = findMatchingEvent(pick.game, events);
      if (!event) {
        console.log(`  No match found: ${pick.game}`);
        return { game: pick.game, betType: pick.betType, pick: pick.pick, odds: pick.odds, confidence: pick.confidence, result: '?', score: '' };
      }

      let result, score;
      if (pick.betType === 'prop') {
        ({ result, score } = await gradePropPick(pick, event, sportData.sport));
      } else {
        ({ result, score } = gradeOnePick(pick, event));
        console.log(`  ${pick.pick}: ${result} (${score})`);
      }

      return { game: pick.game, betType: pick.betType, pick: pick.pick, odds: pick.odds, confidence: pick.confidence, result, score };
    }));

    gradedSports.push({ sport: sportData.sport, picks: gradedPicks });
  }

  // Grade any playerProps from legacy entries (backward compat with old archive format)
  let gradedPlayerProps = picksData.playerProps ?? [];
  if (gradedPlayerProps.length > 0) {
    const espn = ESPN_MAP['NBA'];
    let nbaEvents = [];
    try {
      const nextDate = new Date(date + 'T12:00:00Z');
      nextDate.setUTCDate(nextDate.getUTCDate() + 1);
      const nextDateStr = nextDate.toISOString().slice(0, 10).replace(/-/g, '');
      const [resA, resB] = await Promise.all([
        fetch(`https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/scoreboard?dates=${date.replace(/-/g, '')}`),
        fetch(`https://site.api.espn.com/apis/site/v2/sports/${espn.sport}/${espn.league}/scoreboard?dates=${nextDateStr}`),
      ]);
      const eventsA = resA.ok ? ((await resA.json()).events ?? []) : [];
      const eventsB = resB.ok ? ((await resB.json()).events ?? []) : [];
      const seen = new Set();
      for (const e of [...eventsA, ...eventsB]) {
        if (e.status?.type?.completed && !seen.has(e.id)) { seen.add(e.id); nbaEvents.push(e); }
      }
    } catch { /* graceful */ }

    gradedPlayerProps = await Promise.all(gradedPlayerProps.map(async prop => {
      const event = findMatchingEvent(prop.game, nbaEvents);
      if (!event) return { ...prop, result: '?', score: '' };
      const { result, score } = await gradePropPick({ pick: prop.pick, betType: 'prop' }, event, 'NBA');
      return { ...prop, result, score };
    }));
  }

  return { date, sports: gradedSports, playerProps: gradedPlayerProps };
}

// ─── NBA Player Props ─────────────────────────────────────────────────────
// Focuses on usage-based edges: backups getting starter minutes due to injury,
// and matchup exploits where the prop line hasn't adjusted to a defensive change.
async function getNBAPlayerProps(dateStr) {
  const { hasGames, structuredContext, games } = await buildContext('NBA', dateStr);
  if (!hasGames) return [];

  const gameNames = games.map(g => `${g.awayName} vs ${g.homeName}`).join('\n');

  const prompt = `You are a sharp NBA player prop analyst. Today is ${dateStr}.

Today's NBA games:
${gameNames}

${structuredContext}

Use Google Search to find:
1. NBA injury reports — which starters are OUT or questionable tonight
2. For each injured starter, which backup player absorbs their minutes
3. Whether that backup's prop line has adjusted to reflect the usage spike
4. Any other matchup-based prop edges (e.g. a player facing a weak perimeter defender)

Focus on usage-spike props — when a starter misses, the backup often plays 25-30+ minutes but their prop line was set assuming 15 minutes. That gap is the edge.

Generate up to 5 NBA player prop picks. Each pick must:
- Be for a player confirmed active and playing in one of today's listed games
- Have a specific over/under line (search for the actual prop line if possible, or estimate conservatively)
- Have a clear rationale citing the specific injury or matchup that creates the edge

Pick format — "Player Name Over/Under X.X Points" (or Rebounds, Assists, Threes, Blocks, Steals)
propType must be one of: points, rebounds, assists, steals, blocks, threes

Respond with raw JSON only — no markdown, no code fences:
{"playerProps":[{"player":"...","team":"...","game":"Away vs Home","propType":"points","pick":"Player Name Over 18.5 Points","odds":"-115","confidence":"high|medium","rationale":"3-4 sentences citing specific injury and usage data","caution":null}]}

If fewer than 2 clear edges exist today, return {"playerProps":[]}.`;

  const res = await fetch(
    GEMINI_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        tools: [{ googleSearch: {} }],
        // No maxOutputTokens: thinking counts against it, and the old 2048 cap
        // could cut the JSON off mid-answer, which read as "no props today".
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    }
  );

  if (!res.ok) {
    console.error(`  Player props Gemini error: ${res.status}`);
    return [];
  }

  const { text, sources, queries } = readGemini(await res.json());
  console.log(`  Player props — Search sources: ${sources}, queries: ${queries}`);
  if (sources === 0 && queries === 0) {
    console.error('  Player props answer was not searched — rejecting');
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } catch {
    console.error('  Player props JSON could not be parsed');
    return [];
  }

  const props = parsed?.playerProps ?? [];

  // Validate: player must not be blank, game must match a real game today
  const validGameNames = games.map(g => `${g.awayName} vs ${g.homeName}`.toLowerCase());
  return props.filter(p => {
    if (!p.player?.trim() || !p.game?.trim()) return false;
    // Game field just needs to contain one of the team names
    const gameLower = p.game.toLowerCase().replace(/ vs\. /g, ' vs ');
    return validGameNames.some(vg =>
      vg.split(' vs ').some(team => gameLower.includes(team.split(' ').pop().toLowerCase()))
    );
  }).slice(0, 5);
}

// ─── Main ─────────────────────────────────────────────────────────────────
async function main() {
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const month = parseInt(dateStr.split('-')[1]);

  // PICKS_DRY_RUN=1 → generate and print, but never touch daily-picks.json or
  // picks-archive.json. Used to smoke-test a sport without polluting the archive.
  const DRY_RUN = !!process.env.PICKS_DRY_RUN;
  if (DRY_RUN) console.log('DRY RUN — no files will be written, grading skipped\n');

  let current = null;
  try { current = JSON.parse(readFileSync('daily-picks.json', 'utf8')); } catch { }
  const skip = skipReason(now, dateStr, current);
  if (skip) {
    console.log(`Nothing to do: ${skip}.`);
    return;
  }

  // ─── Grade yesterday's picks ────────────────────────────────────────────
  let archive = [];
  try {
    archive = JSON.parse(readFileSync('picks-archive.json', 'utf8'));
    if (!Array.isArray(archive)) archive = [];
  } catch { archive = []; }

  let yesterdayPicks = null;
  try { yesterdayPicks = JSON.parse(readFileSync('daily-picks.json', 'utf8')); } catch { }

  if (!DRY_RUN && yesterdayPicks?.date && yesterdayPicks.date !== dateStr) {
    const existingEntry = archive.find(e => e.date === yesterdayPicks.date);
    const hasAnyUngraded = existingEntry
      ? existingEntry.sports.some(s => s.picks.some(p => p.result === '?'))
        || (existingEntry.playerProps ?? []).some(p => p.result === '?')
      : false;
    const isRecent = existingEntry
      ? (new Date(dateStr) - new Date(existingEntry.date)) / 86400000 <= 3
      : false;
    const shouldGrade = !existingEntry || (hasAnyUngraded && isRecent);

    if (shouldGrade) {
      const reason = !existingEntry ? 'new entry' : 'has ungraded picks within 3-day window';
      console.log(`\nGrading picks for ${yesterdayPicks.date} (${reason})...`);
      try {
        const graded = await gradePicksForDate(yesterdayPicks);
        archive = archive.filter(e => e.date !== yesterdayPicks.date);
        archive.unshift(graded);
        archive = archive.slice(0, 30);
        writeFileSync('picks-archive.json', JSON.stringify(archive, null, 2));
        console.log(`Archived results for ${yesterdayPicks.date}`);
      } catch (e) {
        console.error('Failed to grade picks:', e.message);
      }
    } else {
      console.log(`\nPicks for ${yesterdayPicks.date} already fully graded.`);
    }
  }

  // ─── Re-grade recent archive entries with pending picks ─────────────────
  function hasGradablePendingPicks(entry) {
    const gamePicksGradable = entry.sports.some(s => {
      if (!ESPN_MAP[s.sport]) return false;
      const sportStats = SPORT_PROP_STATS[s.sport] ?? PROP_STAT_KEYS;
      return s.picks.some(p => {
        if (p.result !== '?') return false;
        if (p.betType === 'prop') {
          const m = p.pick.trim().match(/^.+?\s+(?:Over|Under)\s+[\d.]+\s+(.+)$/i);
          return m ? !!sportStats[m[1].toLowerCase().trim()] : false;
        }
        return true;
      });
    });
    const propPicksGradable = (entry.playerProps ?? []).some(p => {
      if (p.result !== '?') return false;
      const m = (p.pick ?? '').trim().match(/^.+?\s+(?:Over|Under)\s+[\d.]+\s+(.+)$/i);
      return m ? !!PROP_STAT_KEYS[m[1].toLowerCase().trim()] : false;
    });
    return gamePicksGradable || propPicksGradable;
  }

  const recentUngraded = DRY_RUN ? [] : archive.filter(e => {
    const daysDiff = (new Date(dateStr) - new Date(e.date)) / 86400000;
    return daysDiff >= 1 && daysDiff <= 3 && hasGradablePendingPicks(e);
  });
  for (const entry of recentUngraded) {
    console.log(`\nRe-grading archive entry ${entry.date} (partial results)...`);
    try {
      const graded = await gradePicksForDate(entry);
      archive = archive.map(e => e.date === entry.date ? graded : e);
      writeFileSync('picks-archive.json', JSON.stringify(archive, null, 2));
      console.log(`Re-graded ${entry.date}`);
    } catch (e) {
      console.error(`Failed to re-grade ${entry.date}:`, e.message);
    }
  }

  // ─── Generate today's picks ─────────────────────────────────────────────
  const inSeasonSports = getInSeasonSports(month, dateStr);
  console.log(`Date: ${dateStr}, In-season sports:`, inSeasonSports);

  const sports = [];
  let gamesSeen = 0;
  for (const sport of inSeasonSports) {
    console.log(`\nFetching picks for ${sport}…`);
    try {
      const { picks, games } = await getPicksForSport(sport, dateStr);
      gamesSeen += games.length;
      if (picks.length > 0) {
        // Attach records and last5 from ESPN game data
        for (const pick of picks) {
          const g = matchPickToGame(pick, games);
          if (g) {
            pick.awayRecord = g.awayRecord || undefined;
            pick.homeRecord = g.homeRecord || undefined;
            pick.startTime = g.startTime || undefined;
          }
        }
        const teamSet = new Map();
        for (const pick of picks) {
          const g = matchPickToGame(pick, games);
          if (g) {
            if (g.awayTeam) teamSet.set(g.awayTeam, sport);
            if (g.homeTeam) teamSet.set(g.homeTeam, sport);
          }
        }
        if (teamSet.size > 0) {
          console.log(`  Fetching last5 for ${teamSet.size} teams…`);
          const last5Map = {};
          await Promise.all([...teamSet.entries()].map(async ([abbrev, sp]) => {
            last5Map[abbrev] = await fetchTeamLast5(sp, abbrev);
          }));
          for (const pick of picks) {
            const g = matchPickToGame(pick, games);
            if (g) {
              if (last5Map[g.awayTeam]?.length) pick.awayLast5 = last5Map[g.awayTeam];
              if (last5Map[g.homeTeam]?.length) pick.homeLast5 = last5Map[g.homeTeam];
            }
          }
        }
        sports.push({ sport, picks });
        console.log(`  ✓ ${picks.length} picks`);
      } else {
        console.log(`  — No picks generated`);
      }
    } catch (err) {
      console.error(`  ✗ Error:`, err.message);
    }
  }

  // Generate NBA player props (usage-spike / matchup edges)
  let playerProps = [];
  const nbaInSeason = sports.some(s => s.sport === 'NBA');
  if (nbaInSeason) {
    console.log('\nGenerating NBA player props...');
    try {
      playerProps = await getNBAPlayerProps(dateStr);
      console.log(`  ✓ ${playerProps.length} player prop${playerProps.length !== 1 ? 's' : ''}`);
    } catch (err) {
      console.error('  ✗ Player props error:', err.message);
    }
  }

  // Surfaced so the app (and anyone reading the file) can tell that a day's
  // picks were built without verified sportsbook lines.
  const payload = {
    date: dateStr,
    generatedAt: now.toISOString(),
    sports,
    playerProps,
    ...(oddsUnavailable ? { degraded: true, degradedReason: 'odds_unavailable' } : {}),
  };
  if (oddsUnavailable) {
    console.warn('DEGRADED RUN: the Odds API was unavailable (most likely the monthly ' +
                 'allowance is exhausted). Picks were built from ESPN fixtures with ' +
                 'Gemini sourcing lines by search.');
  }
  // Never overwrite a good board with an empty one.
  //
  // On 2026-10-21 Gemini's prepaid credits ran out. Every sport failed at the
  // same step, the script wrote {"sports": [], "playerProps": []}, the Action
  // went green, and the app served an empty board on NBA opening night. Nobody
  // noticed for three days.
  //
  // A board with zero picks is never a legitimate result — the generator
  // already skips sports with no fixtures, so reaching here with nothing means
  // the pipeline failed, not that there was nothing on. Leaving yesterday's
  // file in place is strictly better: stale picks are clearly dated in the UI,
  // an empty app just looks broken. Exiting non-zero turns the Action red,
  // which is the only part of this that actually tells anyone.
  const totalPicks = sports.reduce((n, s) => n + (s.picks?.length ?? 0), 0) + playerProps.length;
  if (totalPicks === 0 && gamesSeen === 0 && !oddsUnavailable) {
    // A real day off (Christmas Eve, the All-Star break). Not a failure, and
    // with hourly runs, calling it one would send a failure email every hour.
    console.log('\nNo games in any in-season sport today — nothing to publish.');
    return;
  }
  if (totalPicks === 0) {
    console.error(
      '\nFATAL: generated 0 picks across all sports — refusing to publish an empty board.\n' +
      'The previous daily-picks.json is left untouched. This is a pipeline failure:\n' +
      'check the Gemini key (402 = prepaid credits depleted), the Odds API quota,\n' +
      'and ESPN availability above.'
    );
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log(`\nDRY RUN — would have written ${sports.length} sport(s):`);
    console.log(JSON.stringify(payload, null, 2));
  } else {
    writeFileSync('daily-picks.json', JSON.stringify(payload, null, 2));
    console.log(`\nWrote ${sports.length} sport(s), ${totalPicks} pick(s) to daily-picks.json`);
  }
}

// Only auto-run main() when this file is the entry point (not when imported).
const isEntryPoint = import.meta.url === `file://${process.argv[1]}`;
if (isEntryPoint) {
  if (!GEMINI_API_KEY) { console.error('GEMINI_API_KEY is not set'); process.exit(1); }
  if (!ODDS_API_KEY)   { console.error('ODDS_API_KEY is not set');   process.exit(1); }
  main().catch(err => { console.error(err); process.exit(1); });
}

export { gradePicksForDate, skipReason, readGemini };
