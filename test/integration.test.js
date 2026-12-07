// Run from the project root:  node --test
// Runs the REAL js/app.js and js/hobbyAgent.js in a sandbox with a fake DOM, fake geolocation, fake
// localStorage and a mocked network, with the clock fixed to 5 Dec 2026, 10:00 local time (UTC+2).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const http = require("http");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const AGENT_SRC = read("js/hobbyAgent.js");
const APP_SRC = read("js/app.js");
const ROAD_SRC = read("js/roads.js");
const ICON_SRC = read("js/icons.js");
const FIXED = Date.UTC(2026, 11, 5, 8, 0, 0);
class FixedDate extends Date {
  constructor(...a) { if (a.length === 0) super(FIXED); else super(...a); }
  static now() { return FIXED; }
}

const LAHTI_T = [-7, -7, -3, 4, 10, 14, 17, 15.5, 10, 4, -1, -4];
const LAHTI_SNOW = [30, 25, 15, 3, 0, 0, 0, 0, 0, 2, 9, 28];
const baseWorld = () => ({
  geoGranted: true, lat: 60.98, lon: 25.66, city: "Lahti",
  temp: -3, precip: 0, wind: 4, code: 3,
  climateT: LAHTI_T, climateSnow: LAHTI_SNOW,
  geo: { sea: 0, water: 120, ski_alpine: 3, ski_nordic: 40, trail: 500, park: 20, golf: 2, climb: 0, pitch: 30, rink: 0, protected: 2, airport: 0 },
  overpassFail: false, sun: [9.4, 15.2], snowDepth: 0.25, marine: null,
  chat: true, // false = AI proxy unavailable
  classify: {
    windsurfing: { kind: "water", outdoor: true, geo: ["sea"], season: { minT: 8 }, limits: { rain: false, maxWind: 12 }, strenuous: true, checks: ["Check local harbour rules."] },
    origami: { kind: "creative", outdoor: false, geo: [], season: null, limits: {} },
  },
  calls: [],
  road: {
    sensors: sensors({ ILMA: -3, TIE_1: -4.2, KITKA1: 0.78, "NÄKYVYYS_KM": 20 }, { KELI_1: "Dry", VAROITUS_1: "OK" }, 5),
    forecasts: [
      { time: "2026-12-05T08:00:00Z", forecastName: "0h", roadTemperature: -4, overallRoadCondition: "NORMAL_CONDITION" },
      { time: "2026-12-05T10:00:00Z", forecastName: "2h", roadTemperature: -3, overallRoadCondition: "POOR_CONDITION", forecastConditionReason: { roadCondition: "PARTLY_ICY" } },
    ],
  },
});
/* Digitraffic station sensor values: numbers, English descriptions, measured `ago` minutes before the fixed clock */
function sensors(nums, texts, ago) {
  const t = new Date(FIXED - ago * 60000).toISOString();
  return [
    ...Object.entries(nums).map(([name, value]) => ({ name, value, measuredTime: t })),
    ...Object.entries(texts).map(([name, d]) => ({ name, value: 1, sensorValueDescriptionEn: d, measuredTime: t })),
  ];
}

function makeApp(world, storage = new Map()) {
  const handlers = {};
  const els = {};
  const el = (sel) => (els[sel] = els[sel] || { textContent: "", innerHTML: "", value: "", scrollTop: 0, scrollHeight: 0, focus() {}, click() {} });
  const document = {
    querySelector: (sel) => (["#clock", "#src", "#title", "#nav", "#view"].includes(sel) ? el(sel) : null),
    addEventListener: (t, fn) => (handlers[t] = handlers[t] || []).push(fn),
  };
  const iso = (h) => `2026-12-05T${String(h).padStart(2, "0")}:00`;
  const hrs = (v) => (Array.isArray(v) ? v : Array.from({ length: 24 }, () => v));
  const respond = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

  const fetch = async (url, opts = {}) => {
    url = String(url);
    world.calls.push(url);
    if (url === "/chat" || url.endsWith("/chat")) {
      if (!world.chat) return respond(503, { error: { message: "no key" } });
      const body = JSON.parse(opts.body);
      (world.models = world.models || []).push(body.model);
      const sys = body.messages[0].content;
      if (/offered to add these hobbies/.test(sys))
        return respond(200, { choices: [{ message: { content: JSON.stringify({ pick: world.offerPick || [] }) } }] });
      if (/classify a hobby/.test(sys)) {
        world.lastClassify = body.messages[1].content;
        world.classifyCalls = (world.classifyCalls || 0) + 1;
        if (world.emptyFirst && world.classifyCalls === 1) return respond(200, { choices: [{ message: { content: "" } }] });
        const c = world.classify[body.messages[1].content.match(/^Hobby: (.+)$/m)[1].toLowerCase()];
        return c ? respond(200, { choices: [{ message: { content: "```json\n" + JSON.stringify(c) + "\n```" } }] }) : respond(200, { choices: [{ message: { content: "I do not know" } }] });
      }
      world.lastSys = sys;
      return respond(200, { choices: [{ message: { content: world.chatReply || "AI answer" } }] });
    }
    if (url.includes("en.wikipedia.org")) {
      if (world.wikiFail) return respond(503, {});
      const name = new URL(url).searchParams.get("gsrsearch").toLowerCase();
      const page = (world.wiki || {})[name];
      return respond(200, page ? { batchcomplete: "", query: { pages: { 1: { pageid: 1, ns: 0, ...page } } } } : { batchcomplete: "" });
    }
    if (url.includes("bigdatacloud")) return respond(200, { city: world.city });
    if (url.includes("overpass")) {
      if (world.overpassFail) return respond(504, {});
      const keys = [...decodeURIComponent(url).matchAll(/\.(\w+) out count;/g)].map((m) => m[1]);
      if (world.venueFail && keys.includes("gym")) return respond(504, {});
      return respond(200, { elements: keys.map((k) => ({ type: "count", id: 0, tags: { total: String(world.geo[k] || 0) } })) });
    }
    if (url.includes("archive-api")) {
      const time = [], t = [], s = [];
      for (let m = 1; m <= 12; m++)
        for (let d = 1; d <= 28; d++) { time.push(`2025-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`); t.push(world.climateT[m - 1]); s.push(world.climateSnow[m - 1] / 28); }
      return respond(200, { daily: { time, temperature_2m_mean: t, snowfall_sum: s } });
    }
    if (url.includes("air-quality")) return respond(200, { hourly: { european_aqi: hrs(25) } });
    if (url.includes("marine-api")) return world.marine ? respond(200, { hourly: { wave_height: hrs(world.marine.wave), sea_surface_temperature: hrs(world.marine.sst) } }) : respond(400, { error: true });
    if (url.includes("uv_index"))
      return respond(200, { elevation: 50, hourly: { uv_index: hrs(0), wind_gusts_10m: hrs(8), snow_depth: hrs(world.snowDepth) },
        daily: { sunrise: [iso(Math.floor(world.sun[0])).slice(0, 11) + String(Math.floor(world.sun[0])).padStart(2, "0") + ":00"], sunset: [iso(Math.floor(world.sun[1])).slice(0, 11) + String(Math.floor(world.sun[1])).padStart(2, "0") + ":00"] } });
    if (url.includes("past_days=92") && url.includes("temperature_2m_mean"))
      return world.iceTemps ? respond(200, { daily: { temperature_2m_mean: world.iceTemps } }) : respond(400, { error: true });
    if (url.includes("api.open-meteo.com/v1/forecast") && world.full) {
      // the real shape: yesterday, today and tomorrow (72 hours) plus daily data
      const days = ["2026-12-04", "2026-12-05", "2026-12-06"];
      const time = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, "0")}:00`));
      const v = (x) => (Array.isArray(x) ? [...x, ...x, ...x].slice(0, 72) : time.map(() => x));
      return respond(200, { utc_offset_seconds: 7200, hourly: { time, temperature_2m: v(world.temp), apparent_temperature: v(world.temp - 4), precipitation: v(world.precip), precipitation_probability: v(world.pop ?? 10),
        wind_speed_10m: v(world.wind), weather_code: v(world.code), is_day: time.map((t) => (+t.slice(11, 13) >= 9 && +t.slice(11, 13) < 15 ? 1 : 0)) },
        daily: { time: days, temperature_2m_max: [0, 1, 2], temperature_2m_min: [-6, -5, -4], sunrise: days.map((d) => d + "T09:20"), sunset: days.map((d) => d + "T15:10") } });
    }
    if (url.includes("api.open-meteo.com/v1/forecast"))
      return respond(200, { utc_offset_seconds: 7200, hourly: { time: Array.from({ length: 24 }, (_, h) => iso(h)), temperature_2m: hrs(world.temp), precipitation: hrs(world.precip), wind_speed_10m: hrs(world.wind), weather_code: hrs(world.code) } });
    if (url.includes("tie.digitraffic.fi")) {
      if (world.roadFail) return respond(503, {});
      const R = world.road;
      if (url.includes("/forecast-sections-simple/forecasts")) return respond(200, { forecastSections: [{ id: "00012_221_000_0", forecasts: R.forecasts }] });
      if (url.includes("/forecast-sections-simple"))
        return respond(200, { features: [{ id: "00012_221_000_0", geometry: { type: "LineString", coordinates: [[25.6, 60.97, 0], [25.67, 60.985, 0]] }, properties: { description: "Vt 12: Hollola - Lahti" } }] });
      if (url.includes("/weathercam/v1/stations"))
        return respond(200, { features: [{ id: "C04660", geometry: { coordinates: [25.6495, 60.9566, 97] }, properties: { name: "vt12_Lahti_Laune", collectionStatus: "GATHERING", presets: [{ id: "C0466001", inCollection: true }, { id: "C0466009", inCollection: true }] } }] });
      if (/\/weather\/v1\/stations\/4072\/data/.test(url)) return respond(200, { sensorValues: R.sensors });
      if (url.includes("/weather/v1/stations"))
        return respond(200, { features: [{ id: 4072, geometry: { coordinates: [25.65, 60.956, 0] }, properties: { name: "vt12_Lahti_Laune", collectionStatus: "GATHERING" } }] });
    }
    throw new Error("unmocked url " + url);
  };

  const sandbox = {
    console, fetch, document, AbortController, URL, URLSearchParams,
    navigator: { geolocation: { getCurrentPosition: (ok, err) => Promise.resolve().then(() => (world.geoGranted ? ok({ coords: { latitude: world.lat, longitude: world.lon } }) : err({ code: 1 }))) } },
    location: { protocol: "http:", origin: "http://localhost:3000" },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, Date: FixedDate,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(ICON_SRC, ctx, { filename: "icons.js" });
  vm.runInContext(AGENT_SRC, ctx, { filename: "hobbyAgent.js" });
  vm.runInContext(ROAD_SRC, ctx, { filename: "roads.js" });
  vm.runInContext(APP_SRC, ctx, { filename: "app.js" });
  const run = (code) => vm.runInContext(code, ctx);
  return { run, ctx, storage, els, handlers, world, S: run("S"), view: () => els["#view"].innerHTML };
}
const settle = async () => { for (let i = 0; i < 400; i++) await new Promise((r) => setImmediate(r)); };
async function boot(over = {}, storage) {
  const world = { ...baseWorld(), ...over };
  const app = makeApp(world, storage);
  await settle();
  return app;
}
const lastReply = (app) => app.S.chat[app.S.chat.length - 1].x;
async function say(app, text) {
  await app.run(`ask(${JSON.stringify(text)})`);
  return lastReply(app);
}
const click = (app, dataset, id = "") => app.handlers.click.forEach((h) => h({ target: { closest: () => ({ dataset, id }) } }));

/* ---------- scenarios ---------- */
test("startup uses the device location and loads the forecast", async () => {
  const app = await boot();
  assert.equal(app.S.hours.length, 24);
  assert.equal(app.run("LOC.name"), "Lahti");
  assert.equal(app.run("nowH()"), 10); // hour at the forecast location (UTC+2)
  assert.equal(app.run("monthH()"), 11);
});

test("unavailable hobby (surfing, no coast) -> not added, saved as future interest, alternatives offered", async () => {
  const app = await boot();
  const txt = await say(app, "add surfing as a hobby");
  assert.match(txt, /Surfing is not available near Lahti/);
  assert.match(txt, /No coastline within 25 km/);
  assert.match(txt, /Saved to Future interests/);
  assert.match(txt, /Alternatives that work here right now/);
  assert.equal(app.S.hobbies.surfing, undefined, "must not become an active hobby");
  assert.equal(app.S.future.length, 1);
  assert.equal(app.S.future[0].id, "surfing");
  assert.ok(app.S.quick.length > 0 && app.S.quick.every((q) => /^Add .+ as a hobby$/.test(q)), "alternatives are offered as chips");
  assert.ok(!app.S.quick.some((q) => /surfing/i.test(q)));
  assert.equal(app.S.flow, null);
  // persisted so it survives a reload
  assert.equal(JSON.parse(app.storage.get("hobbyFutureInterests.v1"))[0].name, "surfing");
});

test("feasible hobby (cross-country skiing in a snowy December) is added with a best slot", async () => {
  const app = await boot();
  const txt = await say(app, "add cross-country skiing as a hobby");
  assert.match(txt, /works near Lahti/);
  assert.match(txt, /Right now \(10:00\): GOOD/);
  assert.match(txt, /Added to your hobbies/);
  assert.equal(app.S.hobbies["cross-country skiing"], true);
  assert.equal(app.S.prof["cross-country skiing"].out, true);
  assert.equal(app.S.future.length, 0);
  assert.doesNotMatch(txt, /Alternatives/);
  app.S.tab = "hobby";
  app.run("render()");
  assert.match(app.view(), /cross-country skiing/); // visible in the existing Hobbies tab
});

test("seasonal potential: swimming is possible here but out of season -> future interest with the window", async () => {
  const app = await boot();
  const txt = await say(app, "add swimming as a hobby");
  assert.match(txt, /out of season/);
  assert.match(txt, /Jul–Aug/);
  assert.equal(app.S.hobbies.swimming, undefined);
  assert.equal(app.S.future[0].status, "out_of_season");
  assert.match(app.S.future[0].when, /Jul–Aug/);
  // adding it again updates the entry instead of duplicating it
  await say(app, "add swimming as a hobby");
  assert.equal(app.S.future.filter((f) => f.id === "swimming").length, 1);
  app.S.tab = "hobby";
  app.run("render()");
  assert.match(app.view(), /FUTURE INTERESTS/);
  assert.match(app.view(), /Not now/);
});

test("asking (not adding) answers from the agent and saves nothing; normal questions are untouched", async () => {
  const app = await boot();
  const txt = await say(app, "Is surfing possible here?");
  assert.match(txt, /not available near Lahti/);
  assert.match(txt, /Say “add surfing as a hobby”/);
  assert.equal(app.S.future.length, 0);
  assert.equal(await say(app, "Can I bike to campus at 9?"), "AI answer"); // not hijacked by the agent
});

test("unknown hobbies are classified by the AI, but the verdict still comes from data", async () => {
  const app = await boot();
  const t1 = await say(app, "add windsurfing as a hobby");
  assert.match(t1, /Windsurfing is not available near Lahti/);
  assert.match(t1, /classified this hobby from general knowledge/);
  assert.match(t1, /suggested by AI, unverified/);
  assert.equal(app.S.future.some((f) => f.name === "windsurfing" && f.profile && f.profile.custom), true);
  const t2 = await say(app, "add origami as a hobby");
  assert.match(t2, /Added to your hobbies/);
  assert.equal(app.S.hobbies.origami, true);
});

test("AI unavailable: falls back to the question flow, including the new 'place' question", async () => {
  const app = await boot({ chat: false });
  const t1 = await say(app, "add kite flying as a hobby");
  assert.match(t1, /no reference data for “kite flying”/);
  assert.equal(app.S.flow.step, "out");
  assert.match(await say(app, "Outdoors"), /particular place nearby/);
  assert.match(await say(app, "Nothing special"), /rain or snow/);
  assert.match(await say(app, "Yes"), /strong wind/);
  assert.match(await say(app, "Yes"), /coldest temperature/);
  assert.match(await say(app, "-5"), /When do you like/);
  const done = await say(app, "Any time");
  assert.match(done, /Kite flying works near Lahti/);
  assert.equal(app.S.hobbies["kite flying"], true);
  assert.equal(app.S.prof["kite flying"].minT, -5);
  assert.equal(app.S.flow, null);
});

test("question flow with a place that does not exist nearby ends as a future interest", async () => {
  const app = await boot({ chat: false });
  await say(app, "add reef diving as a hobby");
  await say(app, "Outdoors");
  assert.match(await say(app, "gibberish"), /Please answer: sea or coast/);
  await say(app, "Sea or coast");
  await say(app, "No");
  await say(app, "No");
  await say(app, "any");
  const done = await say(app, "Any time");
  assert.match(done, /not available near Lahti/);
  assert.equal(app.S.hobbies["reef diving"], undefined);
  assert.equal(app.S.future.some((f) => f.name === "reef diving"), true);
});

test("safety: thunderstorm makes an available hobby 'not safe now' but keeps it as a hobby", async () => {
  const app = await boot({ temp: 15, code: 95, sun: [4, 22] });
  const txt = await say(app, "add hiking as a hobby");
  assert.match(txt, /not safe right now/);
  assert.match(txt, /Thunderstorm risk/);
  assert.match(txt, /No safe slot is left today/);
  assert.match(txt, /Alternatives that work here right now/);
  assert.equal(app.S.hobbies.hiking, true);
  assert.match(app.S.hnote.hiking, /^Not safe now/);
  app.S.tab = "hobby";
  app.run("render()");
  assert.match(app.view(), /Not safe now/);
});

test("unknown conditions: map service down -> hobby added but flagged unverified, never rejected", async () => {
  const app = await boot({ overpassFail: true });
  const txt = await say(app, "add hiking as a hobby");
  assert.match(txt, /could not be verified/);
  assert.match(txt, /Could not check: .*map data/);
  assert.equal(app.S.hobbies.hiking, true);
  assert.match(app.S.hnote.hiking, /Partly unverified/);
  // availability is unknown for a hobby that needs water, but it is not seasonal: added, flagged unverified
  const fish = await say(app, "add fishing as a hobby");
  assert.equal(app.S.hobbies.fishing, true);
  assert.match(fish, /Could not check: Whether the place offers what it needs/);
  assert.match(app.S.hnote.fishing, /Partly unverified/);
  // missing map data does not switch the season check off: December climate still rules surfing out
  const sf = await say(app, "add surfing as a hobby");
  assert.match(sf, /out of season/);
  assert.equal(app.S.hobbies.surfing, undefined);
  // and geography-dependent hobbies are never suggested as alternatives without map data
  assert.ok(!app.S.quick.some((q) => /surfing|fishing|sailing|kayaking|hiking|golf|climbing/i.test(q)));
});

test("future interests are re-checked when the location changes, and can then be added", async () => {
  const app = await boot();
  await say(app, "add surfing as a hobby");
  assert.equal(app.S.future[0].ready, false);

  // move to a warm coast
  Object.assign(app.world, {
    lat: 37.0, lon: -8.9, city: "Sagres", temp: 18, wind: 5, sun: [4, 22],
    geo: { ...app.world.geo, sea: 6 }, climateT: LAHTI_T.map((t) => t + 12), climateSnow: Array(12).fill(0),
    marine: { wave: 1.2, sst: 16 },
  });
  app.run("LOC.manual = true; LOC.lat = 37.0; LOC.lon = -8.9; LOC.name = 'Sagres'; S.hours = [];");
  await app.run("getWeather().then(() => recheckFuture())");
  await settle();
  assert.equal(app.S.future[0].ready, true);
  assert.match(app.S.chat[app.S.chat.length - 1].x, /Good news: surfing is now possible near Sagres/);
  app.S.tab = "hobby";
  app.run("render()");
  assert.match(app.view(), /Possible now/);

  click(app, { fadd: "0" });
  assert.equal(app.S.hobbies.surfing, true);
  assert.equal(app.S.future.length, 0);
  assert.equal(JSON.parse(app.storage.get("hobbyFutureInterests.v1")).length, 0);
});

test("future interests survive a reload, and can be removed", async () => {
  const storage = new Map();
  const a = await boot({}, storage);
  await say(a, "add surfing as a hobby");
  const b = await boot({}, storage); // same browser storage, fresh page
  assert.equal(b.S.future.length, 1);
  assert.equal(b.S.future[0].name, "surfing");
  b.S.tab = "hobby";
  b.run("render()");
  click(b, { fdel: "0" });
  assert.equal(b.S.future.length, 0);
});

test("no location yet: the agent asks for one instead of guessing", async () => {
  const app = await boot({ geoGranted: false });
  assert.equal(app.S.needPlace, true);
  const txt = await say(app, "add surfing as a hobby");
  assert.match(txt, /I need your location/);
  assert.equal(app.S.future.length, 0);
  assert.equal(app.S.hobbies.surfing, undefined);
});

test("existing behaviour is preserved: tasks, existing hobbies, ask while busy", async () => {
  const app = await boot();
  assert.match(await say(app, "add running as a hobby"), /already one of your hobbies/);
  assert.match(await say(app, "add reading as a hobby"), /switched off, so I turned it back on/);
  assert.equal(app.S.hobbies.reading, true);
  await say(app, "add a task");
  assert.equal(app.S.flow.type, "task");
  await say(app, "cancel");
  assert.equal(app.S.flow, null);
  // a second message sent while one is being processed is ignored, not interleaved
  const n = app.S.chat.length;
  const p1 = app.run('ask("add surfing as a hobby")');
  const p2 = app.run('ask("add swimming as a hobby")');
  await Promise.all([p1, p2]);
  assert.equal(app.S.chat.length - n, 2, "only the first message produced a user + assistant pair");
});

/* ---------- chat personalities ---------- */
test("personalities: the chat tab asks first, and the choice is remembered", async () => {
  const storage = new Map();
  const a = await boot({}, storage);
  click(a, { t: "chat" });
  assert.match(a.view(), /How should your assistant talk to you\?/);
  for (const n of ["Straight Shooter", "The Analyst", "Sunny", "Master Yoda"]) assert.ok(a.view().includes(n), n + " is offered");
  click(a, { persona: "sunny" });
  assert.equal(a.S.persona, "sunny");
  assert.match(a.S.chat[0].x, /I'm Sunny/, "the greeting is replaced, not added");
  assert.equal(a.S.chat.length, 1);
  assert.match(a.view(), /Change/);
  // a fresh page with the same storage goes straight to the chat
  const b = await boot({}, storage);
  click(b, { t: "chat" });
  assert.equal(b.S.persona, "sunny");
  assert.doesNotMatch(b.view(), /How should your assistant talk/);
  // changing it later
  click(b, {}, "pchg");
  assert.match(b.view(), /How should your assistant talk/);
  click(b, { persona: "direct" });
  assert.equal(storage.get("chatPersona.v1"), "direct");
  assert.match(b.S.chat[b.S.chat.length - 1].x, /Straight Shooter here/);
});

test("personalities: same verdict, different wording", async () => {
  const pick = async (id) => {
    const app = await boot();
    click(app, { persona: id });
    return app;
  };
  const direct = await pick("direct");
  const d = await say(direct, "add surfing as a hobby");
  assert.match(d, /^Surfing: not available here \(no coastline within 25 km\)\./);
  assert.match(d, /Saved to Future interests\./);
  assert.ok(d.split("\n").length <= 3, "short");
  assert.equal(direct.S.future[0].id, "surfing");

  const sunny = await pick("sunny");
  const s = await say(sunny, "add surfing as a hobby");
  assert.match(s, /Oh no, surfing won't work around Lahti: there's no coastline within 25 km nearby/);
  assert.match(s, /future interests/);
  assert.equal(sunny.S.future[0].id, "surfing");

  const analyst = await pick("analyst");
  assert.match(await say(analyst, "add surfing as a hobby"), /Availability: No coastline within 25 km/);
});


test("personalities: Master Yoda speaks his own way, and things still get done", async () => {
  const app = await boot();
  click(app, { persona: "yoda" });
  assert.match(app.S.chat[0].x, /^Master Yoda, I am\./);
  assert.equal(await say(app, "add a task"), "A new task, hmm? Called, what shall it be?");
  assert.match(await say(app, "Swim practice"), /^At what hour, “Swim practice” happens\?/);
  assert.match(await say(app, "17:00"), /^Travel how, for “Swim practice”\? Bike, walk or car, choose you must\.$/);
  assert.match(await say(app, "walk"), /^Added “Swim practice” at 17:00 by walk, I have\./);
  assert.ok(app.S.tasks.some((t) => t.t === "Swim practice"));
  const sf = await say(app, "add surfing as a hobby");
  assert.match(sf, /No coastline within 25 km near Lahti, there is\./);
  assert.match(sf, /Saved to your future interests, it is\./);
  assert.equal(app.S.future[0].id, "surfing");
  // the old Groot choice is no longer valid: the picker is shown again
  const storage = new Map([["chatPersona.v1", "groot"]]);
  const b = await boot({}, storage);
  click(b, { t: "chat" });
  assert.match(b.view(), /How should your assistant talk to you\?/);
  assert.match(b.view(), /Master Yoda/);
  assert.doesNotMatch(b.view(), /Groot/);
});

test("personalities: Yoda's local answers keep the facts and add some wisdom", async () => {
  const app = await boot({ chat: false });
  click(app, { persona: "yoda" });
  const txt = await say(app, "how are the roads at 16");
  assert.match(txt, /^Hmm\. Road risk at 16:00 is/);
  assert.match(txt, /Slippery, the road to the dark side is\./);
});

/* ---------- short replies to an offer ---------- */
test("short replies: “okay” asks which, “the second one” adds it", async () => {
  const app = await boot();
  await say(app, "add surfing as a hobby");
  const items = app.S.offer.items.map((i) => i.name);
  assert.equal(items.length, 3);
  assert.equal(await say(app, "okay"), `Which one: ${items[0]}, ${items[1]} or ${items[2]}?`);
  assert.deepEqual([...app.S.quick], [...items.map((n) => n.charAt(0).toUpperCase() + n.slice(1)), "All of them"]);
  const txt = await say(app, "the second one");
  assert.ok(app.S.hobbies[items[1]] || app.S.future.some((f) => f.name === items[1]), items[1] + " was checked and filed");
  assert.match(txt, new RegExp(items[1], "i"));
});

test("short replies: a name, “all of them”, “no thanks”, and offers expire", async () => {
  let app = await boot();
  await say(app, "add surfing as a hobby");
  const first = app.S.offer.items[0].name;
  await say(app, first);
  assert.ok(app.S.hobbies[first], "adding by just saying the name");

  app = await boot();
  await say(app, "add surfing as a hobby");
  const names = app.S.offer.items.map((i) => i.name);
  await say(app, "all of them");
  names.forEach((n) => assert.ok(app.S.hobbies[n] || app.S.future.some((f) => f.name === n), n));

  app = await boot();
  await say(app, "add surfing as a hobby");
  assert.equal(await say(app, "no thanks"), "OK, I won't add anything.");
  assert.equal(app.S.offer, null);

  // an unrelated message in between: “okay” no longer adds anything
  app = await boot();
  await say(app, "add surfing as a hobby");
  const before = Object.keys(app.S.hobbies).length;
  await say(app, "How are the roads at 16?");
  await say(app, "okay");
  assert.equal(Object.keys(app.S.hobbies).length, before);

  // “add this as a hobby” with nothing on offer asks which hobby
  app = await boot();
  assert.match(await say(app, "add this as a hobby"), /What is the hobby called\?/);
});

test("short replies: “yes” after asking about a hobby adds that hobby", async () => {
  const app = await boot();
  const q = await say(app, "Is cross-country skiing possible here?");
  assert.match(q, /or just “yes”/);
  assert.equal(app.S.hobbies["cross country skiing"], undefined, "asking adds nothing");
  await say(app, "yes please");
  assert.equal(app.S.hobbies["cross country skiing"], true);
});

test("short replies: vague answers go to the AI, which can only pick an offered hobby", async () => {
  const app = await boot();
  await say(app, "add surfing as a hobby");
  const pick = app.S.offer.items[2].name;
  app.world.offerPick = [pick, "base jumping"]; // anything not offered is ignored
  await say(app, "sure, sounds like a fun thing to try");
  assert.ok(app.S.hobbies[pick] || app.S.future.some((f) => f.name === pick));
  assert.equal(app.S.hobbies["base jumping"], undefined);
});

/* ---------- more knowledge per hobby ---------- */
test("indoor hobbies: nearby places, rainy-day tips and indoor ideas first", async () => {
  const app = await boot({ precip: 2, geo: { ...baseWorld().geo, library: 3, art_shop: 1 } });
  const txt = await say(app, "add writing as a hobby");
  assert.match(txt, /Writing works near Lahti/);
  assert.match(txt, /a good time for it, since it's raining outside \(2 mm\)/);
  assert.match(txt, /Nearby \(map data\): library within 5 km/);
  assert.match(txt, /Good to know: gear: notebook or laptop; cost: low; done on your own/);
  // alternatives on a rainy day start with indoor hobbies
  await say(app, "add surfing as a hobby");
  assert.equal(app.run(`HobbyAgent.byId(${JSON.stringify(app.S.offer.items[0].id)}).outdoor`), false);
  // the Today screen suggests an indoor hobby
  click(app, { t: "home" });
  assert.match(app.view(), /Rain around 10:00: a cosy time for writing/);
});

test("venues: rally racing needs a track, a gym needs a gym; safety and gear are shown", async () => {
  let app = await boot();
  let txt = await say(app, "add rally racing as a hobby");
  assert.match(txt, /not available near Lahti/);
  assert.match(txt, /motorsport or karting track within 40 km/);
  assert.match(await say(app, "add gym as a hobby"), /No gym or fitness centre within 5 km/);

  app = await boot({ geo: { ...baseWorld().geo, motorsport: 1 } });
  txt = await say(app, "add rally racing as a hobby");
  assert.match(txt, /Rally racing works near Lahti/);
  assert.match(txt, /Safety: High risk/);
  assert.match(txt, /Check locally: .*racing licence/);
  assert.match(txt, /Bring today: warm layers, a hat and gloves/);
  assert.equal(app.S.hobbies["rally racing"], true);
});

test("unknown hobbies: the Wikipedia intro is looked up first and given to the AI as reference", async () => {
  const extract = "Windsurfing is a wind-propelled water sport that is a combination of sailing and surfing. It uses a board and a sail, usually on the sea or large lakes.";
  const app = await boot({ wiki: { windsurfing: { title: "Windsurfing", extract, fullurl: "https://en.wikipedia.org/wiki/Windsurfing" } } });
  const t = await say(app, "add windsurfing as a hobby");
  const wikiAt = app.world.calls.findIndex((u) => u.includes("en.wikipedia.org"));
  const aiAt = app.world.calls.findIndex((u) => /chat/.test(u));
  assert.ok(wikiAt >= 0 && wikiAt < aiAt, "Wikipedia is asked before the AI");
  assert.match(app.world.lastClassify, /^Hobby: windsurfing/);
  assert.match(app.world.lastClassify, /Wikipedia article "Windsurfing"/);
  assert.ok(app.world.lastClassify.includes(extract));
  assert.match(t, /general knowledge and the Wikipedia article “Windsurfing”/);
  assert.equal(app.S.future.find((f) => f.name === "windsurfing").profile.ref.url, "https://en.wikipedia.org/wiki/Windsurfing");
});

test("unknown hobbies: no article, a disambiguation page or Wikipedia down -> the AI still classifies", async () => {
  const a = await boot({ wikiFail: true });
  assert.match(await say(a, "add origami as a hobby"), /Added to your hobbies/);
  assert.doesNotMatch(a.world.lastClassify, /Wikipedia/);
  const b = await boot({ wiki: { origami: { title: "Origami (disambiguation)", extract: "Origami may refer to: ".repeat(10), pageprops: { disambiguation: "" } } } });
  const t = await say(b, "add origami as a hobby");
  assert.match(t, /Added to your hobbies/);
  assert.doesNotMatch(t, /Wikipedia/);
  assert.doesNotMatch(b.world.lastClassify, /Wikipedia/);
});

test("wikipedia (pure): url and parsing", () => {
  const A = require("../js/hobbyAgent.js");
  const u = new URL(A.buildWikiUrl(" bog snorkelling "));
  assert.equal(u.searchParams.get("gsrsearch"), "bog snorkelling");
  assert.equal(u.searchParams.get("origin"), "*");
  assert.equal(A.parseWiki(null), null);
  assert.equal(A.parseWiki({ query: { pages: { "-1": { missing: "" } } } }), null);
  assert.equal(A.parseWiki({ query: { pages: { 1: { title: "X", extract: "too short" } } } }), null);
  const r = A.parseWiki({ query: { pages: { 7: { title: "Bog snorkelling", extract: "Bog  snorkelling\nis a sport. ".repeat(100) } } } });
  assert.equal(r.title, "Bog snorkelling");
  assert.equal(r.url, "https://en.wikipedia.org/wiki/Bog_snorkelling");
  assert.ok(r.text.length <= 1500 && !/\s\s|\n/.test(r.text));
  assert.equal(A.classifyMessages("x", null)[1].content, "Hobby: x");
});

test("“I want to try” an unknown hobby: names the Wikipedia article and flags a missing season", async () => {
  // the reported case: the AI gave a park and no season, so the app said it “works” in December
  const bog = { kind: "sport", outdoor: true, geo: ["park"], season: null, limits: {}, near: ["community"] };
  const extract = "Bog snorkelling is a sport in which competitors swim two lengths of a water-filled trench cut through a peat bog.";
  const app = await boot({
    classify: { ...baseWorld().classify, "bog snorkelling": bog },
    wiki: { "bog snorkelling": { title: "Bog snorkelling", extract } },
  });
  const t = await say(app, "I want to try bog snorkelling");
  assert.match(t, /Bog snorkelling may work near Lahti/);
  assert.doesNotMatch(t, /Bog snorkelling works near Lahti/);
  assert.match(t, /Could not check: .*Whether it suits this time of year \(the AI gave no season\)/);
  assert.match(t, /general knowledge and the Wikipedia article “Bog snorkelling”/);
  // the AI is now told the rules that would have prevented this
  assert.match(app.world.lastClassify, /^Hobby: bog snorkelling/);
});

test("the AI model is fixed: no model box in the chat, every request uses openai/gpt-oss-20b", async () => {
  const app = await boot();
  await app.run(`S.persona = "analyst"; S.tab = "chat"`);
  const html = app.run("chat()");
  assert.match(html, /id="ci"/, "the chat itself is shown");
  assert.doesNotMatch(html, /id="cm"|AI model/);
  await say(app, "Can I bike to campus at 9?");
  await say(app, "add windsurfing as a hobby");
  assert.ok(app.world.models.length >= 2);
  assert.ok(app.world.models.every((m) => m === "openai/gpt-oss-20b"));
});

test("server: /chat always forwards openai/gpt-oss-20b, whatever the browser sends", async () => {
  const { spawn } = require("child_process");
  const seen = [];
  const fake = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c)).on("end", () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
  });
  await new Promise((r) => fake.listen(0, r));
  const port = 39000 + Math.floor(Math.random() * 1000);
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(port), GROQ_API_KEY: "test-key", AI_URL: `http://127.0.0.1:${fake.address().port}/v1` },
    stdio: "ignore",
  });
  try {
    const post = async (body) => {
      for (let i = 0; i < 50; i++) {
        try {
          return await fetch(`http://127.0.0.1:${port}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
        } catch (e) {
          await new Promise((r) => setTimeout(r, 100)); // server still starting
        }
      }
      throw new Error("server did not start");
    };
    assert.equal((await post(JSON.stringify({ model: "some-expensive-model", messages: [{ role: "user", content: "hi" }] }))).status, 200);
    assert.equal((await post(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }))).status, 200);
    assert.deepEqual(seen.map((b) => b.model), ["openai/gpt-oss-20b", "openai/gpt-oss-20b"]);
    assert.equal(seen[0].messages[0].content, "hi", "the rest of the request is passed on unchanged");
    assert.equal((await post("not json")).status, 400);
    assert.equal(seen.length, 2, "a bad request is not forwarded");
  } finally {
    srv.kill();
    fake.close();
  }
});

test("an empty AI reply is retried once before falling back to questions", async () => {
  const app = await boot({ emptyFirst: true });
  assert.match(await say(app, "add origami as a hobby"), /Added to your hobbies/);
  assert.equal(app.world.classifyCalls, 2);
});

test("season safety net (pure): only outdoor AI hobbies with no season and no minimum temperature", () => {
  const A = require("../js/hobbyAgent.js");
  const climate = Array.from({ length: 12 }, (_, m) => ({ t: [-7, -7, -3, 4, 10, 14, 17, 15, 10, 4, -1, -4][m], snow: 0 }));
  const se = (raw) => A.seasonal(A.sanitizeProfile(raw, "x"), climate, 11);
  const gap = se({ kind: "sport", outdoor: true, geo: [], season: null, limits: {} });
  assert.equal(gap.state, "unknown");
  assert.equal(gap.aiGap, true);
  assert.equal(se({ kind: "sport", outdoor: true, geo: [], season: null, limits: { minT: -20 } }).state, "year-round");
  assert.equal(se({ kind: "creative", outdoor: false, geo: [] }).state, "year-round");
  assert.equal(se({ kind: "water", outdoor: true, geo: ["water"], season: { minT: 12 }, limits: {} }).inSeason, false);
  assert.equal(A.seasonal(A.byId("hiking"), climate, 11).state, "year-round", "catalogue hobbies are not affected");
  const prompt = A.classifyPrompt();
  assert.match(prompt, /in or on water .* MUST list "water" or "sea"/);
  assert.match(prompt, /outdoor hobby MUST give "season" or "limits\.minT"/);
  assert.match(prompt, /"near" only if it is directly used for this hobby/);
});

test("hobby cards built by the AI are saved, so the AI is asked only once", async () => {
  const storage = new Map();
  const a = await boot({ classify: { ...baseWorld().classify, origami: { kind: "creative", outdoor: false, geo: [], gear: ["square paper"], cost: "low", social: "solo" } } }, storage);
  const t1 = await say(a, "add origami as a hobby");
  assert.match(t1, /gear: square paper/);
  assert.ok(JSON.parse(storage.get("hobbyCards.v1")).origami);
  // a fresh page with the AI unavailable still knows origami (hobbies are saved too, so forget the hobby list first)
  storage.delete("hobbies.v1");
  const b = await boot({ chat: false }, storage);
  const t2 = await say(b, "add origami as a hobby");
  assert.match(t2, /Origami works near Lahti/);
  assert.equal(b.world.calls.filter((u) => /chat/.test(u)).length, 0, "no AI call needed");
});

test("map data in two halves: if only the venue half fails, venues are unknown (not 'unavailable') and nothing is cached", async () => {
  const storage = new Map();
  const app = await boot({ venueFail: true, geo: { ...baseWorld().geo, motorsport: 1 } }, storage);
  const rally = await say(app, "add rally racing as a hobby");
  assert.match(rally, /Rally racing may work near Lahti/);
  assert.match(rally, /Could not check: Whether the place offers what it needs/);
  const hike = await say(app, "add hiking as a hobby");
  assert.match(hike, /Hiking works near Lahti\./, "outdoor places still verified");
  assert.ok(![...storage.keys()].some((k) => k.startsWith("hfa:geo2:")), "a partial map answer is not cached");
  // with both halves the map answer is cached
  const ok = await boot({}, new Map());
  await say(ok, "add hiking as a hobby");
  assert.ok([...ok.storage.keys()].some((k) => k.startsWith("hfa:geo2:")));
});

/* ---------- “I want to try drawing” … “ok add it” ---------- */
test("interest in a hobby runs the real check, and “ok add it” adds it (the reported conversation)", async () => {
  const app = await boot();
  click(app, { persona: "sunny" });
  const t1 = await say(app, "I want to try drawing");
  assert.match(t1, /drawing works near Lahti/i);
  assert.match(t1, /just say “yes”/i);
  assert.equal(app.S.hobbies.drawing, undefined, "showing interest adds nothing yet");
  assert.equal(app.world.lastSys, undefined, "answered by the app, not the AI");
  await say(app, "ok add it");
  assert.equal(app.S.hobbies.drawing, true);
});

test("interest: other phrasings, unknown hobbies, and commute sentences are left alone", async () => {
  let app = await boot();
  assert.match(await say(app, "I'd like to learn to draw"), /Drawing works near Lahti/);
  app = await boot();
  assert.match(await say(app, "I'm thinking about rally racing"), /Rally racing is not available near Lahti/);

  app = await boot();
  const t = await say(app, "I want to try origami");
  assert.match(t, /Origami works near Lahti/);
  await say(app, "yes");
  assert.equal(app.S.hobbies.origami, true);

  app = await boot({ chat: false });
  assert.match(await say(app, "I want to try underwater basket weaving"), /Want me to add “underwater basket weaving” as a hobby\? Say “yes”/);
  assert.match(await say(app, "yes"), /I have no reference data for “underwater basket weaving”/);

  app = await boot();
  await say(app, "I want to try to bike to campus at 9");
  assert.equal(app.S.hobbies.cycling, true, "unchanged");
  assert.doesNotMatch(app.S.chat[app.S.chat.length - 1].x, /works near/);
});

test("“add it” uses the hobby mentioned in the chat, and the AI is told to say “yes”", async () => {
  // the user mentioned it
  let app = await boot();
  await say(app, "is drawing relaxing");
  assert.match(app.world.lastSys, /The user may want the hobby "drawing"\. .*just say "yes"/);
  assert.doesNotMatch(app.world.lastSys, /say "add a hobby"/);
  await say(app, "add it");
  assert.equal(app.S.hobbies.drawing, true);

  // “yes” works too, because the AI was told to say so
  app = await boot();
  await say(app, "is drawing relaxing");
  await say(app, "yes");
  assert.equal(app.S.hobbies.drawing, true);

  // the AI named exactly one hobby
  app = await boot({ chatReply: "On a grey day like this, you could try painting!" });
  await say(app, "what should I do this evening");
  await say(app, "ok add it");
  assert.equal(app.S.hobbies.drawing, true);

  // the AI named two: “it” is unclear, so nothing is guessed
  app = await boot({ chatReply: "Perfect for a bike ride or a quick walk." });
  await say(app, "what should I do this evening");
  assert.equal(await say(app, "ok add it"), "What would you like to add: a hobby or a task?");
  assert.deepEqual([...app.S.quick], ["Add a hobby", "Add a task"]);
});

test("“add it” with nothing to refer to asks, and the remembered hobby expires", async () => {
  let app = await boot();
  assert.equal(await say(app, "ok add it"), "What would you like to add: a hobby or a task?");
  app = await boot();
  await say(app, "is drawing relaxing");
  await say(app, "how are the roads at 16");
  await say(app, "will it rain");
  await say(app, "how cold is it");
  assert.equal(await say(app, "add it"), "What would you like to add: a hobby or a task?");
  assert.equal(app.S.hobbies.drawing, undefined);
});

/* ---------- roads ---------- */
const RoadAgent = require("../js/roads.js");
const rainAt = (...hs) => Array.from({ length: 24 }, (_, h) => (hs.includes(h) ? 0.8 : 0));

test("roads: a fresh measurement from the nearest Fintraffic station is shown and used for “now”", async () => {
  const app = await boot();
  click(app, { t: "road" });
  const v = app.view();
  assert.match(v, /Measured 5 min ago at Road 12, Lahti Laune \(2\.7 km\)/);
  assert.match(v, /<div class="big"[^>]*>Low</, "dry road with good grip beats the cold-weather estimate");
  assert.match(v, /Grip<\/small><b>0\.78 \(good\)/);
  assert.match(v, /Surface<\/small><b>Dry/);
  assert.match(v, /FINTRAFFIC ROAD FORECAST · VT 12: HOLLOLA - LAHTI/);
  assert.match(v, /\+2h <small>\(12:00\)<\/small><\/span><span class="pill Moderate">Poor<\/span><small>road -3°C · road partly icy/);
  assert.match(v, /src="https:\/\/weathercam\.digitraffic\.fi\/C0466001\.jpg\?t=\d+"/);
  assert.match(v, /CC BY 4\.0/);
  assert.doesNotMatch(v, /Surface temp/, "the old made-up station box is gone");
  click(app, { cam: "1" });
  assert.match(app.view(), /C0466009\.jpg/);
  // the AI is told about the measurement and the official forecast
  await say(app, "how are the roads");
  assert.match(app.world.lastSys, /Measured at Road 12, Lahti Laune: Dry, road surface -4\.2°C, grip 0\.78/);
  assert.match(app.world.lastSys, /Fintraffic forecast for Vt 12: Hollola - Lahti: Now Normal, \+2h Poor \(road partly icy\)/);
});

test("roads: an old measurement is not used for “now”; an icy one is High with reasons", async () => {
  let app = await boot({ road: { ...baseWorld().road, sensors: sensors({ ILMA: -3, TIE_1: -4 }, { KELI_1: "Dry" }, 200) } });
  click(app, { t: "road" });
  assert.match(app.view(), /Estimated from the forecast/);
  assert.match(app.view(), /<div class="big"[^>]*>Moderate</);
  assert.match(app.view(), /too old to use for “now”/);

  app = await boot({ road: { ...baseWorld().road, sensors: sensors({ ILMA: -1, TIE_1: -2, KITKA1: 0.25 }, { KELI_1: "Icy", VAROITUS_1: "Warning" }, 3) } });
  const rn = app.run("roadNow()");
  assert.equal(rn.level, "High");
  assert.equal(rn.measured, true);
  assert.deepEqual([...rn.reasons], ["Road surface: Icy", "Very low grip (friction 0.25)", "Station warning: Warning"]);
});

test("roads: black ice after rain, with the reason in alerts, task advice and chat", async () => {
  const app = await boot({ precip: rainAt(14), chat: false });
  assert.equal(app.run("road(S.hours[14])"), "High");
  assert.match(app.run("roadInfo(14).reasons[0]"), /^Sleet or rain on a near-freezing road \(-3°C\): ice can form$/);
  assert.equal(app.run("road(S.hours[16])"), "High");
  assert.equal(app.run("roadInfo(16).reasons[0]"), "Rain at 14:00, now -3°C: black ice likely");
  assert.equal(app.run("road(S.hours[21])"), "Moderate", "six hours after the rain only the cold remains");
  // alerts say why
  assert.ok(app.run("alerts()").some((a) => /High road risk around 14:00: sleet or rain on a near-freezing road/.test(a.x)), JSON.stringify(app.run("alerts()")));
  // a bike task at 16 says why and what to do
  app.run('S.tasks.push({ t: "Gym", h: 16, mode: "bike" })');
  const adv = app.run('taskScore(S.tasks[S.tasks.length - 1]).adv');
  assert.match(adv, /Rain at 14:00, now -3°C: black ice likely\. Very slippery for bikes: only with studded tyres/);
  // offline chat answer has the reason and advice for the way of travelling
  const txt = await say(app, "how are the roads at 16 by bike");
  assert.match(txt, /^Road risk at 16:00 is High \(-3°C, 0 mm precipitation\)\. Why: Rain at 14:00, now -3°C: black ice likely\. Very slippery for bikes/);
});

test("roads: “When should I leave …?” picks a safer departure before the task", async () => {
  const app = await boot({ precip: rainAt(14) });
  app.run('S.tasks.push({ t: "Drive to work", h: 15, mode: "car" })');
  const txt = await say(app, "When should I leave for work?");
  assert.match(txt, /^For “Drive to work” at 15:00 \(car\): road risk at 15:00 is High \(Rain at 14:00, now -3°C: black ice likely\)\./);
  assert.match(txt, /Leaving at 12:00 is better: road risk Moderate, score 100 vs 70\./);
  assert.equal(app.world.lastSys, undefined, "answered by the app, not the AI");
});

test("roads: outside Finland nothing is fetched from Digitraffic, and a failing service is harmless", async () => {
  let app = await boot({ lat: 52.52, lon: 13.4, city: "Berlin" });
  assert.equal(app.world.calls.filter((u) => /digitraffic/.test(u)).length, 0);
  click(app, { t: "road" });
  assert.match(app.view(), /Live road data is only available in Finland/);
  assert.match(app.view(), /Estimated from the forecast/);

  app = await boot({ roadFail: true });
  click(app, { t: "road" });
  assert.match(app.view(), /Estimated from the forecast/);
  assert.match(app.view(), /RISK BY HOUR/);
  assert.doesNotMatch(app.view(), /ROAD CAMERA/);
});

test("road estimate: freezing rain, yesterday's rain, frost and fog (pure function)", () => {
  const H = (o) => Array.from({ length: 24 }, (_, h) => ({ h, temp: 2, precip: 0, wind: 3, code: 3, ...(o[h] || {}) }));
  assert.equal(RoadAgent.estimate(H({ 9: { code: 66, precip: 1 } }), [], 9).reasons[0], "Freezing rain: roads can turn to ice instantly");
  const yesterday = H({ 22: { precip: 1, code: 61 } });
  const e = RoadAgent.estimate(H({ 1: { temp: -2 } }), yesterday, 1);
  assert.equal(e.level, "High");
  assert.equal(e.reasons[0], "Rain at 22:00 yesterday, now -2°C: black ice likely");
  assert.match(RoadAgent.estimate(H({ 5: { temp: -1, dew: -1.5 } }), [], 5).reasons[0], /frost likely/);
  assert.equal(RoadAgent.estimate(H({ 7: { vis: 150 } }), [], 7).reasons[0], "Fog: visibility about 200 m");
  assert.equal(RoadAgent.estimate(H({ 7: { vis: 80 } }), [], 7).reasons[0], "Fog: visibility about 80 m");
  // the ground temperature counts as the road surface when it is known
  assert.equal(RoadAgent.estimate(H({ 3: { temp: 3, soil: -1, precip: 0.5, code: 61 } }), [], 3).level, "High");
});

/* ---------- tasks, hobbies and the Today screen ---------- */
test("tasks and hobbies are saved, so they survive a reload", async () => {
  const storage = new Map();
  const a = await boot({}, storage);
  await say(a, "add cross-country skiing as a hobby");
  click(a, { hb: "photography" }); // pause one
  a.run('S.tasks = S.tasks.filter((t) => t.t !== "Grocery run"); saveTasks()');
  const b = await boot({}, storage);
  assert.equal(b.S.hobbies["cross-country skiing"], true);
  assert.equal(b.S.hobbies.photography, false);
  assert.equal(b.S.hprofile["cross-country skiing"].outdoor, true);
  assert.deepEqual([...b.S.tasks.map((t) => t.t)], ["Bike to campus", "Evening walk"]);
});

test("tasks: minutes and “tomorrow” from the chat, a status, the best time to leave, passed tasks", async () => {
  const app = await boot({ full: true, chat: false });
  assert.equal(app.S.next.length, 24, "tomorrow's hours are loaded");
  await say(app, "add a task: gym tomorrow at 8:15 by bike");
  const gym = app.S.tasks.find((t) => t.t === "Gym");
  assert.equal(gym.h, 8);
  assert.equal(gym.m, 15);
  assert.equal(gym.day, "2026-12-06");
  assert.match(lastReply(app), /^Added task “Gym” tomorrow at 08:15 \(bike\)\. Weather score \d+\/100/);
  // asked step by step, with minutes
  await say(app, "add a task");
  await say(app, "Lunch with Mia");
  await say(app, "12:45");
  assert.match(await say(app, "walk"), /^Added task “Lunch with Mia” at 12:45 \(walk\)/);
  // the Tasks tab: status, Earlier today for the 9:00 task (it is 10:00 now), Tomorrow section
  click(app, { t: "tasks" });
  const v = app.view();
  assert.match(v, /Earlier today/);
  assert.match(v, /<h2 class="sec">Tomorrow<\/h2>/);
  assert.match(v, /badge (good|care|bad)">(Good|Take care|Not ideal)</);
  assert.match(v, /type="time"/);
  // a passed task is not counted in alerts or the AI context
  assert.ok(!app.run("alerts()").some((a) => /Bike to campus/.test(a.x)));
  assert.doesNotMatch(app.run("ctx()"), /Bike to campus/);
});

test("tasks: a black-ice car trip says when to leave; removing a task can be undone; edit keeps its place", async () => {
  const app = await boot({ precip: rainAt(14) });
  app.run('S.tasks.push({ t: "Gym", h: 16, m: 30, mode: "car" }); sortTasks()');
  const r = app.run('taskScore(S.tasks.find((t) => t.t === "Gym"))');
  assert.equal(r.status.label, "Take care");
  assert.equal(r.why, "Rain at 14:00, now -3°C: black ice likely");
  assert.ok(r.tip.length > 0, "what to do by car");
  assert.equal(r.leave.better, true);
  click(app, { t: "tasks" });
  assert.match(app.view(), /Best time to leave: 1[3-6]:00/);
  const i = app.S.tasks.findIndex((t) => t.t === "Gym");
  click(app, { del: String(i) });
  assert.ok(!app.S.tasks.some((t) => t.t === "Gym"));
  assert.match(app.view(), /Removed “Gym”/);
  click(app, {}, "undo");
  assert.ok(app.S.tasks.some((t) => t.t === "Gym"));
  // edit: the form is filled in and Save replaces the task
  const j = app.S.tasks.findIndex((t) => t.t === "Gym");
  click(app, { edit: String(j) });
  assert.match(app.view(), /EDIT TASK/);
  assert.match(app.view(), /value="16:30"/);
});

test("hobbies tab: best slot from the agent's hour checks (daylight), remove with undo, add goes to the chat", async () => {
  const app = await boot({ full: true });
  const p = app.run('hobbyPlan("running")');
  assert.equal(p.when, "today");
  assert.ok(p.h >= 10 && p.h <= 14, "a daylight hour today (sun 09:20–15:10): " + p.h);
  assert.ok(p.tips.length > 0, "what to bring");
  assert.equal(app.run('hobbyPlan("reading")').label, "Good any time");
  click(app, { t: "hobby" });
  assert.match(app.view(), /class="ring good"/);
  assert.match(app.view(), /Best today 1\d:00–1\d:00|Good right now/);
  click(app, { hdel: "cycling" });
  assert.equal(app.S.hobbies.cycling, undefined);
  click(app, {}, "undo");
  assert.equal(app.S.hobbies.cycling, true);
  // after dark today: the best slot moves to tomorrow
  app.run("S.off = 7200 + 7 * 3600"); // pretend it is 17:00 there
  assert.match(app.run('hobbyPlan("running")').label, /^Best tomorrow/);
});

test("today: rolling 24-hour strip into tomorrow, high/low, sunrise, your-day card and a 24-hour clock", async () => {
  const app = await boot({ full: true });
  click(app, { t: "home" });
  const v = app.view();
  const tiles = v.match(/class="hr[^"]*" data-h="\d+" data-d="\d"/g);
  assert.equal(tiles.length, 24, "now until the same hour tomorrow");
  assert.match(tiles[0], /data-h="10" data-d="0"/);
  assert.match(tiles[23], /data-h="9" data-d="1"/);
  assert.match(v, /<small>Now<\/small>/);
  assert.match(v, /H 1° · L -5°/);
  assert.match(v, /Feels like -7°/);
  assert.match(v, /09:20/);
  assert.match(v, /YOUR DAY/);
  assert.match(v, /Tomorrow/);
  assert.match(app.els["#clock"].textContent, /^10:00$/);
  assert.match(app.els["#src"].textContent, /updated 10:00/);
  // picking a tomorrow hour shows tomorrow in the hero
  click(app, { h: "9", d: "1" });
  assert.match(app.view(), /Tomorrow 09:00/);
});

/* ---------- lake ice ---------- */
const days = (n, t) => Array.from({ length: n }, () => t);
test("ice fishing: lakes not frozen yet -> not added, saved for later with the ice estimate", async () => {
  // a mild autumn and early December (like Lahti in 2026): no ice
  const app = await boot({ iceTemps: [...days(60, 4), ...days(5, -4), ...days(7, 3)] });
  const txt = await say(app, "I want to add ice fishing as a hobby");
  assert.match(txt, /Ice fishing is possible near Lahti, but the lake ice is probably not thick enough yet/);
  assert.match(txt, /Ice: Lakes near Lahti have probably not frozen over yet \(about 0 cm, estimated from the last weeks' temperatures, not measured\); at least 10 cm/);
  assert.equal(app.S.hobbies["ice fishing"], undefined, "not added");
  assert.equal(app.S.future[0].status, "no_ice");
  assert.match(app.S.future[0].when, /re-checked automatically/);
  // plain fishing is a different hobby now
  assert.equal(app.run('HobbyAgent.lookup("ice fishing").id'), "ice fishing");
  assert.equal(app.run('HobbyAgent.lookup("fishing").id'), "fishing");
  // friendly wording
  click(app, { persona: "sunny" });
  assert.match(await say(app, "add ice fishing as a hobby"), /Not yet! 🧊 The lakes near Lahti probably haven't frozen over yet/);
});

test("ice fishing: a cold winter -> added, with the estimated thickness and a warning to check locally", async () => {
  const app = await boot({ iceTemps: [...days(30, 3), ...days(60, -8)] });
  const txt = await say(app, "add ice fishing as a hobby");
  assert.match(txt, /Added to your hobbies/);
  assert.match(txt, /Ice: Lake ice near Lahti: about 35 cm, estimated/);
  assert.match(txt, /Check locally before stepping on it/);
  assert.match(txt, /Safety: Never go on the ice alone/);
  // spring thaw: the Hobbies tab never sends anyone onto thin ice
  app.S.hctx.val.ice = { cm: 3, fdd: 60, thawDays: 7 };
  assert.match(app.run('hobbyPlan("ice fishing").label'), /^No good slot/);
  assert.match(app.run('hobbyPlan("ice fishing").why'), /Lake ice too thin/);
});

test("ice estimate (pure): needs enough days, lakes cool first, thaw takes ice away", () => {
  const A = require("../js/hobbyAgent.js");
  assert.equal(A.estimateIce(days(20, -10)), null, "too little history");
  assert.equal(A.estimateIce([...days(40, 5), ...days(10, -5)]).cm, 0, "50 frost degree-days: the lake is still cooling");
  assert.equal(A.estimateIce([...days(30, 2), ...days(60, -8)]).cm, 35); // 1.7 × √(480 − 60)
  assert.equal(A.estimateIce([...days(30, 2), ...days(60, -8), ...days(10, 5)]).cm, 33, "a thaw thins it"); // 1.7 × √(430 − 60) = 32.7
  assert.equal(A.iceCheck(A.byId("ice fishing"), null, "Lahti").state, "unknown");
  assert.equal(A.iceCheck(A.byId("fishing"), { cm: 0 }, "Lahti").state, "none", "open-water fishing does not need ice");
});

test("map servers down: an older saved map answer is used instead of nothing", async () => {
  const storage = new Map();
  const a = await boot({}, storage);
  await say(a, "add hiking as a hobby");
  const k = [...storage.keys()].find((x) => x.startsWith("hfa:geo2:"));
  const saved = JSON.parse(storage.get(k));
  saved.t -= 30 * 24 * 3600e3; // a month old
  storage.set(k, JSON.stringify(saved));
  const b = await boot({ overpassFail: true }, storage);
  const txt = await say(b, "is hiking possible here?");
  assert.match(txt, /Hiking works near Lahti/);
  assert.doesNotMatch(txt, /could not be verified/);
});
