// Saves NHL data next to the page (nhl/ folder) so Newsdesk can read it without
// cross-site restrictions. Run by .github/workflows/nhl-data.yml. Node 20+, no packages.
import { mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
const API = "https://api-web.nhle.com/v1/", TEAM = "MTL", OUT = "nhl";

async function get(path){
  for (let i = 0; i < 3; i++){
    try {
      const r = await fetch(API + path, { headers: { "user-agent": "newsdesk-data/1.0" } });
      if (r.ok) return await r.json();
      if (r.status === 404) return null;
    } catch {}
    await new Promise(s => setTimeout(s, 1500 * (i + 1)));
  }
  throw new Error("fetch failed: " + path);
}
const nm = o => o == null ? "" : typeof o === "object" ? (o.default || "") : String(o);
const slimTeam = t => ({ abbrev: t.abbrev, placeName: nm(t.placeName), commonName: nm(t.commonName), score: t.score, logo: t.logo, darkLogo: t.darkLogo });
const slimGame = g => ({ id: g.id, gameType: g.gameType, startTimeUTC: g.startTimeUTC, gameState: g.gameState, gameScheduleState: g.gameScheduleState,
  venue: nm(g.venue), tvBroadcasts: [...new Set((g.tvBroadcasts || []).map(b => b.network).filter(Boolean))].map(network => ({ network })),
  awayTeam: slimTeam(g.awayTeam), homeTeam: slimTeam(g.homeTeam), periodDescriptor: g.periodDescriptor, gameOutcome: g.gameOutcome });
const slimWeek = j => ({ previousStartDate: j.previousStartDate, nextStartDate: j.nextStartDate,
  gameWeek: (j.gameWeek || []).map(d => ({ date: d.date, games: (d.games || []).map(slimGame) })) });
const slimLanding = l => {
  const s = (l && l.summary) || {};
  const per = list => (list || []).map(p => ({ periodDescriptor: p.periodDescriptor, goals: p.goals, penalties: p.penalties }));
  const goals = per(s.scoring).map(p => ({ periodDescriptor: p.periodDescriptor, goals: (p.goals || []).map(x => ({
    teamAbbrev: x.teamAbbrev, name: x.name, goalsToDate: x.goalsToDate, awayScore: x.awayScore, homeScore: x.homeScore, timeInPeriod: x.timeInPeriod,
    strength: x.strength, goalModifier: x.goalModifier, assists: (x.assists || []).map(a => ({ name: a.name, assistsToDate: a.assistsToDate })) })) }));
  const pens = per(s.penalties).map(p => ({ periodDescriptor: p.periodDescriptor, penalties: p.penalties || [] }));
  return { summary: { scoring: goals, penalties: pens } };
};
async function save(file, data){
  const text = JSON.stringify(data);
  let old = null; try { old = await readFile(file, "utf8"); } catch {}
  if (old !== text) await writeFile(file, text);
}
const etDate = t => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const minusDays = (d, n) => new Date(Date.parse(d + "T12:00:00Z") - n * 864e5).toISOString().slice(0, 10);

await mkdir(`${OUT}/schedule`, { recursive: true }); await mkdir(`${OUT}/standings`, { recursive: true }); await mkdir(`${OUT}/box`, { recursive: true });

// 1. Canadiens season schedule (drives the banner).
const club = await get(`club-schedule-season/${TEAM}/now`);
const clubGames = ((club && club.games) || []).map(slimGame);
await save(`${OUT}/club.json`, { games: clubGames });

// 2. League schedule: last week, this week, next week.
const thisWeek = slimWeek(await get("schedule/now"));
const weeks = [thisWeek];
if (thisWeek.previousStartDate) weeks.push(slimWeek(await get("schedule/" + thisWeek.previousStartDate)));
if (thisWeek.nextStartDate) weeks.push(slimWeek(await get("schedule/" + thisWeek.nextStartDate)));
const keepWeeks = new Set();
for (const w of weeks){ const first = w.gameWeek[0] && w.gameWeek[0].date; if (!first) continue; keepWeeks.add(first + ".json"); await save(`${OUT}/schedule/${first}.json`, w); }
await save(`${OUT}/schedule/index.json`, { current: thisWeek.gameWeek[0] && thisWeek.gameWeek[0].date, weeks: [...keepWeeks].map(f => f.slice(0, 10)).sort() });
for (const f of await readdir(`${OUT}/schedule`)) if (f !== "index.json" && !keepWeeks.has(f)) await rm(`${OUT}/schedule/${f}`);

// 3. Standings for today and the two days before (the page steps back a day while a Canadiens result is on hold).
const today = etDate(Date.now()), keepStd = new Set();
for (const d of [today, minusDays(today, 1), minusDays(today, 2)]){
  const s = await get("standings/" + d);
  if (s && (s.standings || []).length){ keepStd.add(d + ".json"); await save(`${OUT}/standings/${d}.json`, { standings: s.standings }); }
}
for (const f of await readdir(`${OUT}/standings`)) if (!keepStd.has(f)) await rm(`${OUT}/standings/${f}`);

// 4. Box scores for finished games in those weeks, and Canadiens games from the last 3 weeks.
const now = Date.now();
const finals = new Map();
for (const w of weeks) for (const d of w.gameWeek) for (const g of d.games) if (g.gameState === "OFF" || g.gameState === "FINAL") finals.set(g.id, g);
for (const g of clubGames) if ((g.gameState === "OFF" || g.gameState === "FINAL") && now - Date.parse(g.startTimeUTC) < 21 * 864e5) finals.set(g.id, g);
const have = new Set(await readdir(`${OUT}/box`));
for (const id of finals.keys()){
  if (have.has(id + ".json")){   // refetch until the NHL marks the result official ("OFF")
    try { if (JSON.parse(await readFile(`${OUT}/box/${id}.json`, "utf8")).boxscore.gameState === "OFF") continue; } catch {}
  }
  const [boxscore, landing] = await Promise.all([get(`gamecenter/${id}/boxscore`), get(`gamecenter/${id}/landing`)]);
  if (boxscore && (boxscore.gameState === "OFF" || boxscore.gameState === "FINAL")) await save(`${OUT}/box/${id}.json`, { boxscore, landing: slimLanding(landing) });
}
for (const f of have) if (!finals.has(Number(f.replace(".json", "")))) await rm(`${OUT}/box/${f}`);
console.log(`club ${clubGames.length} games · ${weeks.length} weeks · standings ${[...keepStd]} · ${finals.size} box scores`);
