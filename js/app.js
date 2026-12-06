/* The API key lives on the server (server.js), never in this file. */
const PROXY = location.protocol !== "file:";
/* ---------- small shared helpers for the hobby feasibility agent (logic lives in js/hobbyAgent.js) ---------- */
const FUT_KEY = "hobbyFutureInterests.v1";
const HFA_STORE = {
  get(k) {
    try {
      return JSON.parse(localStorage.getItem("hfa:" + k));
    } catch (e) {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem("hfa:" + k, JSON.stringify(v));
    } catch (e) {}
  },
};
function loadFuture() {
  try {
    const v = JSON.parse(localStorage.getItem(FUT_KEY));
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
}
async function fetchJson(url, ms = 8000) {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/* No default city: the device location, or a city the user picks, fills this in. */
const LOC = { name: "", lat: null, lon: null, live: false, manual: false, note: "" };
const S = {
  tab: "home",
  needPlace: false, // true while we are asking the user to choose a city
  places: [], // city search results
  pq: "", // last search text
  pmsg: "", // message shown in the city picker
  off: null, // UTC offset (seconds) of the forecast location
  sel: new Date().getHours(),
  selDay: 0, // 0 = the selected hour is today, 1 = tomorrow (the Today strip rolls past midnight)
  hours: [],
  prev: [], // yesterday's hours: lets the road check see last night's rain (black ice)
  next: [], // tomorrow's hours (empty without a 2-day forecast)
  day: null, // today's high/low and sunrise/sunset: { max, min, rise, set }
  tom: null, // the same for tomorrow
  updated: null, // when the forecast was loaded ("HH:MM")
  hprofile: Object.create(null), // agent profile per hobby (what the Hobbies tab checks the hours against)
  editTask: null, // index of the task being edited on the Tasks tab
  toast: null, // { msg, undo } shown at the bottom (e.g. “Task removed · Undo”)
  anim: false, // play the page-enter animation on the next render (tab change only)
  rd: null, // live road data (js/roads.js): nearest station, Fintraffic forecasts, camera
  rdLoading: false,
  rsel: null, // hour picked on the Roads tab
  camI: 0, // which view of the road camera is shown
  src: "",
  model: "openai/gpt-oss-20b",
  hobbies: {
    running: true,
    cycling: true,
    photography: true,
    reading: false,
  },
  prof: Object.create(null), // weather profiles for hobbies added via chat
  future: loadFuture(), // hobbies that are not possible here/now; saved to revisit
  hnote: Object.create(null), // short feasibility note per active hobby
  hctx: null, // cached location context for the feasibility agent
  busy: false, // a chat message is being processed
  flow: null, // add-task / add-hobby conversation in progress
  quick: [], // quick-reply chips for the current question
  persona: null, // chat personality id (see PERSONAS); null until the user picks one
  pickPersona: false, // true while the user is changing personality
  lastHobby: null, // last hobby mentioned in the chat { name, id, turn }: what “add it” refers to
  offer: null, // hobbies the assistant just suggested: { main, items }; lets “okay” / “the second one” act on them
  tasks: [], // { t, h, m, mode, day: "YYYY-MM-DD" }; loaded from localStorage below
  chat: [
    {
      r: "a",
      x: "Hi! Ask me things like “Can I bike to campus at 9?” or “When is the best time to run today?” You can also say “add a task” or “add a hobby”. New hobbies are checked against your location, the season and today’s conditions.",
    },
  ],
};

/* ---------- SAVED TASKS AND HOBBIES (survive a reload) ---------- */
const TASK_KEY = "tasks.v1";
const HOB_KEY = "hobbies.v1";
const pad2 = (n) => String(n).padStart(2, "0");
const hhmm = (h, m = 0) => pad2(h) + ":" + pad2(m || 0);
const taskTime = (t) => hhmm(t.h, t.m);
/* date at the forecast location, `add` days from today: "2026-12-05" */
function dayKey(add = 0) {
  const d =
    S.off == null
      ? new Date(Date.now() - new Date(Date.now()).getTimezoneOffset() * 60000)
      : new Date(Date.now() + S.off * 1000);
  d.setUTCDate(d.getUTCDate() + add);
  return d.toISOString().slice(0, 10);
}
/* 0 = today, 1 = tomorrow, -1 = an earlier day, 2 = later; tasks without a date are today's */
function taskDay(t) {
  if (!t.day) return 0;
  if (t.day === dayKey(0)) return 0;
  if (t.day === dayKey(1)) return 1;
  return t.day < dayKey(0) ? -1 : 2;
}
function sortTasks() {
  S.tasks.sort((a, b) => taskDay(a) - taskDay(b) || a.h - b.h || (a.m || 0) - (b.m || 0));
}
function loadTasks() {
  try {
    const v = JSON.parse(localStorage.getItem(TASK_KEY));
    if (Array.isArray(v)) return v.filter((t) => t && t.t && taskDay(t) >= 0);
  } catch (e) {}
  const today = dayKey(0);
  return [
    { t: "Bike to campus", h: 9, m: 0, mode: "bike", day: today },
    { t: "Grocery run", h: 16, m: 0, mode: "car", day: today },
    { t: "Evening walk", h: 19, m: 0, mode: "walk", day: today },
  ];
}
function saveTasks() {
  try {
    localStorage.setItem(TASK_KEY, JSON.stringify(S.tasks));
  } catch (e) {}
}
function loadHobbies() {
  try {
    const v = JSON.parse(localStorage.getItem(HOB_KEY));
    if (v && v.hobbies && typeof v.hobbies === "object") {
      S.hobbies = v.hobbies;
      for (const k of ["prof", "hnote", "hprofile"]) Object.assign(S[k], v[k] || {});
    }
  } catch (e) {}
}
function saveHobbies() {
  try {
    localStorage.setItem(
      HOB_KEY,
      JSON.stringify({ hobbies: S.hobbies, prof: S.prof, hnote: S.hnote, hprofile: S.hprofile }),
    );
  } catch (e) {}
}
S.tasks = loadTasks();
sortTasks();
loadHobbies();

/* ---------- CHAT PERSONALITIES ----------
   Chosen the first time the Chat tab is opened, saved in localStorage, changeable later.
   style  -> how the hobby agent words its verdict (js/hobbyAgent.js explain())
   prompt -> extra instruction for the AI model
   Personalities only change the wording: every check and every add still happens the same way. */
const PERSONA_KEY = "chatPersona.v1";
const PERSONAS = [
  {
    id: "direct",
    emoji: "⚡",
    name: "Straight Shooter",
    blurb: "Short answers, no fluff.",
    style: "concise",
    prompt: "Answer in one or two short sentences. No greetings, no filler, no emojis.",
    hello: "Straight Shooter here. Ask about biking, roads, tasks or hobbies, or say “add a task” / “add a hobby”.",
  },
  {
    id: "analyst",
    emoji: "🔬",
    name: "The Analyst",
    blurb: "Full reasoning, numbers and sources.",
    style: "detailed",
    prompt:
      "Give a detailed, technical answer: quote the exact numbers from the context (temperature, precipitation, wind, road risk, scores), explain your reasoning step by step and mention any uncertainty. Use up to 6 sentences or a short list.",
    hello:
      "The Analyst here. I'll show the numbers behind every answer: temperature, precipitation, wind, road risk and scores. Ask things like “Can I bike to campus at 9?”, or say “add a task” / “add a hobby”. New hobbies are checked against map data, last year's climate and today's forecast.",
  },
  {
    id: "sunny",
    emoji: "🌞",
    name: "Sunny",
    blurb: "Warm, upbeat and full of energy!",
    style: "friendly",
    prompt:
      "Be warm, enthusiastic and chatty, like an excited friend who loves helping. Use a few fitting emojis. Keep it to 2-4 sentences.",
    hello:
      "Hiii, I'm Sunny! 🌞 So happy you're here! Ask me anything about your day, like “Can I bike to campus at 9?”, or say “add a hobby” and I'll check if it works where you are! ✨",
  },
  {
    id: "yoda",
    emoji: "🧙",
    name: "Master Yoda",
    blurb: "Wise, he is. Funny, also. Hmm.",
    style: "yoda",
    prompt:
      "Speak like Master Yoda: put the object or complement first and the subject and verb last (“Ready for the rain, you must be.”). Be wise and a little philosophical in a funny way, add one short proverb-like remark, and sometimes say “Hmm” or “young one”. Keep every fact and number exact. 2-4 sentences.",
    hello:
      "Master Yoda, I am. Hmm. About the weather, your tasks and your hobbies, ask me you may. Check the forecast before the bike ride, a wise one does.",
  },
];
function loadPersona() {
  try {
    const id = localStorage.getItem(PERSONA_KEY);
    return PERSONAS.some((p) => p.id === id) ? id : null;
  } catch (e) {
    return null;
  }
}
const persona = () => PERSONAS.find((p) => p.id === S.persona) || null;
/* Text that is already worded for the current personality (the hobby agent's styled verdicts). */
const voiced = (text) => ({ voiced: true, text });
/* Master Yoda's versions of the app's own fixed messages. */
const YODA_LINES = [
  [/^OK, cancelled\. Nothing was added\.$/, () => "Cancelled, it is. Added, nothing was."],
  [/^OK, I won't add anything\.$/, () => "Add nothing, I will. Your choice, the wise one respects."],
  [/^Sure! What should the task be called\?$/, () => "A new task, hmm? Called, what shall it be?"],
  [/^What time is “(.+)”\? \((.+)\)$/, (m) => `At what hour, “${m[1]}” happens? (${m[2]})`],
  [/^How will you do “(.+)”: bike, walk or car\?$/, (m) => `Travel how, for “${m[1]}”? Bike, walk or car, choose you must.`],
  [/^Added task “(.+)” (tomorrow )?at (\d{1,2}:\d\d) \((\w+)\)\. Weather score (\d+)\/100\. (.*)$/,
    (m) => `Added “${m[1]}” ${m[2] ? "for tomorrow " : ""}at ${m[3]} by ${m[4]}, I have. ${m[5]} out of 100, the weather scores. ${m[6]} Hmm.`],
  [/^Please give the (task|hobby) a name \(or say cancel\)\.$/, (m) => `A name, the ${m[1]} needs. Give it one, you must. (Or “cancel”, say.)`],
  [/^I didn't catch a time\. (.*)$/, (m) => `Catch the time, I did not. ${m[1]}`],
  [/^Sure! What is the hobby called\?$/, () => "A new hobby, seek you do? Its name, tell me."],
  [/^“(.+)” is already one of your hobbies\.$/, (m) => `Already yours, “${m[1]}” is. Hmm.`],
  [/^“(.+)” was switched off, so I turned it back on\.$/, (m) => `Switched off, “${m[1]}” was. On again, now it is.`],
  [/^I have no reference data for “(.+)”, so I'll ask a few questions instead\.$/, (m) => `Know “${m[1]}”, I do not. Questions, ask you I must.`],
  [/^Checking this for (.+)…$/, (m) => `Look into this for ${m[1]}, I will… Patience.`],
  [/^Still checking, one moment\.$/, () => "Still looking, I am. Patience, young one."],
  [/^Sorry, the check failed: (.+)$/, (m) => `Failed, the check has: ${m[1]}. Clouded, the Force is.`],
  [/^I need your location and today's forecast first\.?(.*)$/, (m) => `Your location and the forecast, first I need.${m[1]}`],
  [/^Good news: (.+) is now possible near (.+?)\. (.*)$/, (m) => `Good news, there is! Possible near ${m[2]}, ${m[1]} now is. ${m[3]}`],
  [/^Which one: (.+)\?$/, (m) => `Which one, hmm? ${m[1]}?`],
  [/^What would you like to add: a hobby or a task\?$/, () => "Add what, hmm? A hobby or a task?"],
  [/^Want me to add “(.+)” as a hobby\? Say “yes” and I'll ask a few questions about it\.$/,
    (m) => `“${m[1]}”, add it shall I? “Yes”, say, and questions I will ask.`],
  [/^\(I classified this hobby from general knowledge, so double-check the requirements\.\)$/,
    () => "(From general knowledge, this hobby I judged. Double-check it, you should.)"],
  [/^\(I classified this hobby from general knowledge and the Wikipedia article “(.+)”, so double-check the requirements\.\)$/,
    (m) => `(From general knowledge and the Wikipedia scroll “${m[1]}”, this hobby I judged. Double-check it, you should.)`],
];
const YODA_WISDOM = [
  [/road risk|icy|slippery/i, "Slippery, the road to the dark side is."],
  [/rain|snow|precipitation|umbrella/i, "Wet, you may get. Melt, you will not."],
  [/score \d+\/100/i, "Do or do not. There is no try."],
  [/°c/i, "Feel the temperature, you must. Hmm."],
  [/./, "Patience you must have, young one."],
];
function yoda(t) {
  let known = false;
  const lines = t.split("\n").map((line) => {
    for (const [re, fn] of YODA_LINES) {
      const m = line.match(re);
      if (m) {
        known = true;
        return fn(m);
      }
    }
    return line;
  });
  const out = lines.join("\n");
  if (known) return out;
  if (/\?/.test(t)) return "Hmm. " + out; // questions keep their wording, so the answer options stay clear
  // anything else (weather numbers, task reviews): keep the facts, add one piece of wisdom
  return "Hmm. " + out + "\n" + YODA_WISDOM.find(([re]) => re.test(t))[1];
}
/* Re-voice a reply written by the app (not the AI) for the current personality. */
function voice(text) {
  if (text && text.voiced) return text.text;
  const p = persona();
  if (!p || typeof text !== "string") return text;
  const t = text.trim();
  if (p.id === "yoda") return yoda(t);
  if (p.id === "direct") return t.replace(/^(sure|ok|okay)[!,.]\s*/i, "");
  if (p.id === "sunny") {
    if (/^(added|good news)/i.test(t)) return "Woohoo! 🎉 " + t;
    if (/^(sorry|please|i didn'?t catch|yes or no)/i.test(t)) return t + " 🙏";
    if (/\?\s*$/.test(t)) return t + " 😊";
    if (/[\p{Extended_Pictographic}]/u.test(t)) return t; // already has emojis (hobby agent's friendly style)
    return t + " ✨";
  }
  return t; // The Analyst: the app's own wording is already the detailed one
}
function choosePersona(id) {
  const first = !S.persona;
  S.persona = id;
  S.pickPersona = false;
  try {
    localStorage.setItem(PERSONA_KEY, id);
  } catch (e) {}
  const p = persona();
  const hello = { r: "a", x: p.hello };
  // first choice: the personality's greeting replaces the generic one
  if (first && S.chat.length === 1 && S.chat[0].r === "a") S.chat[0] = hello;
  else S.chat.push(hello);
  render();
}
S.persona = loadPersona();
if (S.persona) S.chat[0] = { r: "a", x: persona().hello };


/* current hour at the forecast location (device hour until weather loads) */
function nowH() {
  return S.off == null
    ? new Date().getHours()
    : new Date(Date.now() + S.off * 1000).getUTCHours();
}
function nowM() {
  return S.off == null
    ? new Date().getMinutes()
    : new Date(Date.now() + S.off * 1000).getUTCMinutes();
}
/* the hours of a day: 0 = today, 1 = tomorrow, -1 = yesterday */
const hoursOf = (d) => (d === 1 ? S.next : d === -1 ? S.prev : S.hours);
/* sunrise/sunset of today or tomorrow, as decimal hours (the hobby agent's numbers if the daily forecast is missing) */
function sunOf(d = 0) {
  const s = d === 1 ? S.tom : S.day;
  if (s && s.rise != null && s.set != null) return { rise: s.rise, set: s.set };
  const env = d === 0 && S.hctx && S.hctx.val && S.hctx.val.env;
  if (env && env.sun) return env.sun;
  const lit = hoursOf(d).filter((x) => x.day === true);
  return lit.length ? { rise: lit[0].h, set: lit[lit.length - 1].h + 1 } : null;
}
/* is it dark at hour h of day d: the forecast's is_day, else sunrise/sunset, else a rough guess */
function isDark(h, d = 0) {
  const x = hoursOf(d)[h];
  if (x && typeof x.day === "boolean") return !x.day;
  const sun = sunOf(d);
  return sun ? h + 0.5 < sun.rise || h + 0.5 > sun.set : h < 7 || h >= 19;
}
const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value).replace(
    /[&<>]/g,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character],
  );

/* ---------- DATA LAYER (swap providers here) ---------- */
function sample() {
  return Array.from({ length: 24 }, (_, h) => {
    const sn = h >= 13 && h <= 17;
    return {
      h,
      temp: Math.round(-3 + 3 * Math.sin(((h - 9) * Math.PI) / 12)),
      precip: sn ? (h == 15 ? 1.2 : 0.6) : 0,
      wind: 3 + Math.round(3 * Math.abs(Math.sin(h / 5))),
      code: sn ? 73 : h >= 10 && h <= 12 ? 1 : 3,
    };
  });
}
async function placeName(lat, lon) {
  try {
    const c = new AbortController();
    setTimeout(() => c.abort(), 4000);
    const u = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`;
    const j = await (await fetch(u, { signal: c.signal })).json();
    return j.city || j.locality || j.principalSubdivision || "Your location";
  } catch (e) {
    return "Your location";
  }
}
function locate() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      LOC.note = "This browser has no location support";
      return resolve();
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        LOC.lat = p.coords.latitude;
        LOC.lon = p.coords.longitude;
        LOC.live = true;
        LOC.note = "";
        LOC.name = "Your location";
        resolve(); // do not wait for the place name
        placeName(LOC.lat, LOC.lon).then((n) => {
          LOC.name = n;
          render();
        });
      },
      (err) => {
        LOC.note =
          err.code === 1
            ? "Location permission was denied"
            : err.code === 2
              ? "Your position could not be determined"
              : "The location request timed out";
        resolve();
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  });
}
async function getWeather() {
  try {
    const c = new AbortController();
    setTimeout(() => c.abort(), 4000);
    // dew point, ground temperature, visibility and snowfall feed the road check; past_days=1 adds yesterday,
    // forecast_days=2 adds tomorrow (the Today strip rolls 24 hours ahead, tasks can be planned for tomorrow)
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${LOC.lat}&longitude=${LOC.lon}&hourly=temperature_2m,apparent_temperature,precipitation,precipitation_probability,wind_speed_10m,weather_code,is_day,dew_point_2m,soil_temperature_0cm,visibility,snowfall&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset&past_days=1&forecast_days=2&timezone=auto&wind_speed_unit=ms`;
    const j = await (await fetch(u, { signal: c.signal })).json(),
      H = j.hourly;
    const val = (k, i) => (Array.isArray(H[k]) && typeof H[k][i] === "number" ? H[k][i] : undefined);
    const all = H.time.map((_, i) => ({
      h: i % 24,
      temp: Math.round(H.temperature_2m[i]),
      feels: val("apparent_temperature", i) == null ? undefined : Math.round(H.apparent_temperature[i]),
      precip: H.precipitation[i],
      pop: val("precipitation_probability", i),
      wind: Math.round(H.wind_speed_10m[i]),
      code: H.weather_code[i],
      day: val("is_day", i) == null ? undefined : H.is_day[i] === 1,
      dew: val("dew_point_2m", i),
      soil: val("soil_temperature_0cm", i),
      vis: val("visibility", i),
      snow: val("snowfall", i),
    }));
    // 72 hours = yesterday, today, tomorrow; 48 = yesterday and today; 24 = today only
    const n = all.length;
    const tag = (a, d) => a.map((x) => ((x.d = d), x));
    S.prev = n >= 48 ? tag(all.slice(0, 24), -1) : [];
    S.hours = tag(n >= 48 ? all.slice(24, 48) : all.slice(0, 24), 0);
    S.next = n >= 72 ? tag(all.slice(48, 72), 1) : [];
    // daily high/low and sunrise/sunset (as decimal hours), matched to the dates of the hourly data
    const D = j.daily || {};
    const clock = (s) => (typeof s === "string" && s.length >= 16 ? +s.slice(11, 13) + +s.slice(14, 16) / 60 : null);
    const dayOf = (date) => {
      const i = Array.isArray(D.time) ? D.time.indexOf(date) : -1;
      if (i < 0) return null;
      const g = (k) => (Array.isArray(D[k]) && D[k][i] != null ? D[k][i] : null);
      return {
        max: g("temperature_2m_max") == null ? null : Math.round(g("temperature_2m_max")),
        min: g("temperature_2m_min") == null ? null : Math.round(g("temperature_2m_min")),
        rise: clock(g("sunrise")),
        set: clock(g("sunset")),
      };
    };
    const date = (i) => (H.time[i] ? String(H.time[i]).slice(0, 10) : "");
    S.day = dayOf(date(n >= 48 ? 24 : 0));
    S.tom = n >= 72 ? dayOf(date(48)) : null;
    S.off = j.utc_offset_seconds;
    S.sel = nowH();
    S.selDay = 0;
    S.updated = hhmm(nowH(), nowM());
    S.src = "Open-Meteo · updated " + S.updated;
  } catch (e) {
    S.off = null;
    S.prev = [];
    S.next = [];
    S.day = S.tom = null;
    S.hours = sample();
    S.src = "Sample data (offline)";
  }
  sortTasks(); // “tomorrow” may have become “today” since the last load
}
/* Live road data (Finland: Fintraffic Digitraffic). Loads in the background; the Roads tab updates when it arrives. */
async function loadRoads() {
  S.rd = null;
  S.rsel = null;
  S.camI = 0;
  if (LOC.lat == null) return;
  S.rdLoading = true;
  render();
  try {
    S.rd = await RoadAgent.loadRoad({ lat: LOC.lat, lon: LOC.lon, off: S.off, fetchJson, store: HFA_STORE });
  } catch (e) {
    S.rd = null;
  }
  S.rdLoading = false;
  render();
}

/* ---------- START-UP / CITY PICKER ---------- */
async function init() {
  S.hours = [];
  S.needPlace = false;
  render();
  if (!LOC.manual) {
    await locate();
    if (!LOC.live) {
      S.pmsg = LOC.note + ". Which city do you want the weather for?";
      S.needPlace = true;
      render();
      return;
    }
  }
  await getWeather();
  render();
  loadRoads(); // background
  recheckFuture(); // future interests may have become possible at this place
}
async function searchPlace() {
  const q = $("#pc").value.trim();
  S.pq = q;
  if (!q) return;
  const [n, ...rest] = q.split(","),
    hint = rest.join(" ").trim().toLowerCase();
  S.places = [];
  S.pmsg = "Searching…";
  render();
  try {
    const c = new AbortController();
    setTimeout(() => c.abort(), 6000);
    const u = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(n.trim())}&count=10&language=en&format=json`;
    const j = await (await fetch(u, { signal: c.signal })).json();
    let r = j.results || [];
    if (hint)
      r = r.filter((p) =>
        [p.country, p.admin1, p.country_code].some(
          (v) => v && v.toLowerCase().includes(hint),
        ),
      );
    S.places = r.slice(0, 6);
    S.pmsg = r.length
      ? "Pick one:"
      : "No match found. Try a city name, optionally with its country (for example Paris, France).";
  } catch (e) {
    S.pmsg = "Search failed. Check your connection and try again.";
  }
  render();
  const i = $("#pc");
  if (i) i.focus();
}
function pickPlace(i) {
  const p = S.places[i];
  if (!p) return;
  LOC.lat = p.latitude;
  LOC.lon = p.longitude;
  LOC.name = [p.name, p.country].filter(Boolean).join(", ");
  LOC.live = false;
  LOC.manual = true;
  LOC.note = "";
  S.needPlace = false;
  S.hours = [];
  render();
  getWeather().then(() => {
    render();
    recheckFuture();
  });
}

/* ---------- MODEL ---------- */
/* Road risk for an hour of today: the estimate from js/roads.js, which also looks at the hours before (black ice).
   For the current hour a fresh measurement from a real road station wins (roadNow). */
function roadInfo(h, d = 0) {
  if (d === 1) return S.next[h] ? RoadAgent.estimate(S.next, S.hours, h) : { level: "Low", reasons: [] };
  return RoadAgent.estimate(S.hours, S.prev, h);
}
function road(x) {
  return roadInfo(x.h, x.d === 1 ? 1 : 0).level;
}
function roadNow() {
  return RoadAgent.nowRisk(roadInfo(nowH()), S.rd && S.rd.station);
}
/* advice for walking / bike / car at an hour, with lights when it is dark and the Finnish winter-tyre rule */
function roadAdvice(h, info, d = 0) {
  const m = monthH();
  return RoadAgent.advice(info.level, info.reasons, {
    dark: isDark(h, d),
    winterTyres: !!(S.rd && S.rd.area) && (m === 11 || m <= 1),
  });
}
const STATUS = (sc) =>
  sc == null
    ? { label: "No forecast yet", cls: "none" }
    : sc >= 85
      ? { label: "Good", cls: "good" }
      : sc >= 70
        ? { label: "Take care", cls: "care" }
        : { label: "Not ideal", cls: "bad" };
/* minutes since midnight at the location; a task is “passed” once its start time is behind us */
const nowMins = () => nowH() * 60 + nowM();
const taskPassed = (t) => taskDay(t) < 0 || (taskDay(t) === 0 && t.h * 60 + (t.m || 0) < nowMins());
/* Weather score for a task, with the reason and what to do.
   adv is the one-line version (chat, alerts); head / why / tip are the same split up for the task card. */
function taskScore(t) {
  const d = taskDay(t);
  const hrs = hoursOf(d);
  const x = d >= 0 && d <= 1 ? hrs[t.h] : null;
  if (!x) {
    const why = d > 1 ? "Forecast is only available for today and tomorrow." : "No forecast for this time yet.";
    return { sc: null, fl: [], adv: why, head: "No forecast yet", why: "", tip: why, status: STATUS(null), leave: null };
  }
  let sc = 100,
    fl = [];
  const out = t.mode !== "car";
  const r = road(x);
  if (out) {
    if (x.precip > 0) {
      sc -= Math.min(40, 25 + x.precip * 12);
      fl.push("precipitation");
    }
    if (x.temp < -8) {
      sc -= 25;
      fl.push("very cold");
    }
    if (x.wind >= 9) {
      sc -= 15;
      fl.push("strong wind");
    }
  }
  if (t.mode === "bike" && r !== "Low") {
    sc -= r == "High" ? 35 : 15;
    fl.push("slippery road");
  }
  if (t.mode === "car" && r !== "Low") {
    sc -= r === "High" ? 30 : 10;
    fl.push(r === "High" ? "road risk high" : "slippery patches");
  }
  if (t.mode === "walk" && r !== "Low") {
    sc -= r === "High" ? 15 : 10;
    fl.push(r === "High" ? "icy pavements" : "slippery pavements");
  }
  sc = Math.max(0, Math.round(sc));
  let adv = "Good to go.";
  let head = sc >= 85 ? "Good to go" : "Doable, with care";
  if (sc < 70) {
    const alt = best((h) => taskFit(t, hrs[h]), [t.h - 3, t.h + 3]);
    adv =
      alt != null && alt != t.h
        ? `Move to ${alt}:00 or leave earlier${t.mode === "bike" ? "; consider the bus" : ""}.`
        : "Consider switching transport mode.";
    head = adv.replace(/\.$/, "");
  }
  // slippery roads: say why, and what to do for this way of travelling
  const info = roadInfo(t.h, d);
  const tip = info.level !== "Low" ? roadAdvice(t.h, info, d)[t.mode] || "" : "";
  const why = info.level !== "Low" && info.reasons.length ? info.reasons[0] : fl.length ? cap(fl.join(", ")) : "";
  if (info.level !== "Low" && info.reasons.length) adv += ` ${info.reasons[0]}. ${tip}`.trimEnd();
  return { sc, fl, adv, head, why, tip, status: STATUS(sc), leave: d === 0 ? leaveFor(t, t.mode) : null };
}
/* the best hour to set off, up to 3 hours before the task and not in the past (arriving late is not an option) */
function leaveFor(t, mode) {
  const now = nowH();
  const trip = { ...t, mode };
  const fit = (h) => (h < now || !S.hours[h] ? -1 : taskFit(trip, S.hours[h]));
  const at = best(fit, [t.h - 3, t.h]);
  if (at == null || at === t.h || fit(at) <= fit(t.h)) return { at: t.h, better: false, fit };
  return { at, better: true, fit };
}
/* “When should I leave for campus?” */
const LEAVE_RE = /\b(when (should|do|can|shall) i (leave|go|head out|set off|start)|best time to (leave|drive|go|head out|set off))\b/i;
function leaveAnswer(q) {
  const today = S.tasks.filter((x) => taskDay(x) === 0);
  if (!LEAVE_RE.test(q) || !today.length) return null;
  const words = q.toLowerCase().match(/[a-z]{4,}/g) || [];
  const now = nowH();
  const t =
    today.find((x) => words.some((w) => x.t.toLowerCase().includes(w))) ||
    today.find((x) => x.h >= now) ||
    today[0];
  const mode = parseMode(q) || t.mode;
  const L = leaveFor(t, mode);
  const info = roadInfo(t.h);
  const lead = `For “${t.t}” at ${taskTime(t)} (${mode}): road risk at ${t.h}:00 is ${info.level}${info.reasons.length ? ` (${info.reasons[0]})` : ""}.`;
  if (!L.better) return `${lead} ${t.h}:00 is already the best time. ${roadAdvice(t.h, info)[mode]}`;
  const ai = roadInfo(L.at);
  return `${lead} Leaving at ${L.at}:00 is better: road risk ${ai.level}, score ${L.fit(L.at)} vs ${L.fit(t.h)}. ${roadAdvice(L.at, ai)[mode]}`;
}
function taskFit(t, x) {
  return t.mode === "car"
    ? 100 - (road(x) == "High" ? 30 : 0)
    : 100 -
        (x.precip > 0 ? 35 : 0) -
        (x.wind >= 9 ? 15 : 0) -
        (road(x) !== "Low" && t.mode === "bike" ? 25 : 0);
}
function hobFit(k, x) {
  if (S.prof[k]) return profFit(S.prof[k], x);
  let s = 100;
  const r = road(x);
  if (k === "running") {
    if (x.precip > 0) s -= 35;
    if (x.temp < -10 || x.temp > 22) s -= 30;
    if (x.wind >= 8) s -= 15;
    if (r === "High") s -= 30;
  }
  if (k === "cycling") {
    if (x.precip > 0) s -= 45;
    if (x.temp < -3) s -= 25;
    if (x.wind >= 7) s -= 20;
    if (r !== "Low") s -= 30;
  }
  if (k === "photography") {
    s =
      55 +
      (x.code <= 2 ? 30 : 0) +
      (x.code >= 71 && x.code <= 77 ? 25 : 0) -
      (x.precip > 0 && x.code < 70 ? 30 : 0);
    if (x.h < 9 || x.h > 15) s -= 25;
  }
  if (k === "reading") {
    s =
      40 +
      (x.precip > 0 ? 30 : 0) +
      (x.temp < -5 ? 20 : 0) +
      (x.h >= 17 ? 10 : 0);
  }
  return Math.max(0, Math.min(100, s));
}
function best(f, rng) {
  let b = null,
    bs = -1;
  const [a, z] = rng || [8, 21];
  for (let h = Math.max(0, a); h <= Math.min(23, z); h++) {
    const v = f(h);
    if (v > bs) {
      bs = v;
      b = h;
    }
  }
  return b;
}
function isIndoor(k) {
  if (S.prof[k]) return !S.prof[k].out;
  const p = HobbyAgent.lookup(k);
  return !!p && !p.outdoor;
}
/* ---------- HOBBY PLAN: the best slot for each hobby, from the same checks the hobby agent uses ---------- */
/* the catalogue's current definition wins (so fixes like the ice check reach hobbies saved earlier);
   the saved profile is for hobbies the catalogue does not know (AI-classified or from the questions) */
function hobbyProfile(k) {
  return HobbyAgent.lookup(k) || S.hprofile[k] || null;
}
/* what the agent's hour check needs, for today (0) or tomorrow (1); gusts/UV/air only once the context is loaded */
function planCtx(d) {
  const c = (S.hctx && S.hctx.val) || {};
  const sun = sunOf(d);
  if (d === 1) return { hours: S.next, road, env: { sun }, air: null, marine: null, geo: c.geo, ice: c.ice };
  return { hours: S.hours, road, env: { ...(c.env || {}), sun }, air: c.air, marine: c.marine, geo: c.geo, ice: c.ice };
}
/* load the location context in the background (map data is cached for a week), then show the richer plan */
function ensureHobbyCtx() {
  if (LOC.lat == null || !S.hours.length) return;
  const key = LOC.lat.toFixed(2) + "," + LOC.lon.toFixed(2);
  if (S.hctx && S.hctx.key === key && S.hctx.hours === S.hours) return;
  hobbyContext().then(render, () => {});
}
function hobbyPlan(k) {
  const prof = hobbyProfile(k);
  const custom = !prof && S.prof[k];
  const indoor = prof ? !prof.outdoor : custom ? !custom.out : false;
  const now = nowH();
  const plan = { k, prof, indoor, when: null, h: null, score: null, flags: [], tips: [], nearby: [], gear: [] };
  const c0 = planCtx(0);
  if (prof && S.hctx && S.hctx.val) plan.nearby = HobbyAgent.nearby(prof, c0.geo).found;
  if (prof && prof.card && Array.isArray(prof.card.gear)) plan.gear = prof.card.gear.slice(0, 3);
  if (indoor) {
    const cozy = HobbyAgent.badOutside(c0, now);
    return {
      ...plan,
      when: "any",
      score: 100,
      label: "Good any time",
      why: cozy ? `A good time for it: ${cozy}.` : "Indoors, so the weather does not matter.",
    };
  }
  const check = (d, h) => {
    const x = hoursOf(d)[h];
    if (!x) return null;
    if (prof) {
      const r = HobbyAgent.hourCheck(prof, planCtx(d), h);
      return { d, h, score: r.score, ok: r.level === "good", unsafe: r.level === "unsafe", flags: r.flags.map((f) => f.text) };
    }
    const s = custom ? profFit(custom, x) : hobFit(k, x);
    return { d, h, score: s, ok: s >= 70, unsafe: false, flags: [] };
  };
  const scan = (d, a, z) => {
    const out = [];
    for (let h = a; h <= z; h++) {
      const r = check(d, h);
      if (r) out.push(r);
    }
    return out;
  };
  const top = (list) => list.reduce((b, r) => (!b || r.score > b.score ? r : b), null);
  const today = now <= 22 ? scan(0, Math.max(now, 6), 22) : [];
  const tomorrow = scan(1, 6, 22);
  const pick = top(today.filter((r) => r.ok)) || top(tomorrow.filter((r) => r.ok));
  if (pick) {
    const span = `${hhmm(pick.h)}–${hhmm(pick.h + 1 > 23 ? 0 : pick.h + 1)}`;
    const label =
      pick.d === 0 ? (pick.h === now ? "Good right now" : `Best today ${span}`) : `Best tomorrow ${span}`;
    return {
      ...plan,
      when: pick.d === 0 ? "today" : "tomorrow",
      h: pick.h,
      d: pick.d,
      score: pick.score,
      label,
      flags: pick.flags,
      why: pick.flags.length ? pick.flags.join(" · ") : "Conditions look good.",
      tips: prof ? HobbyAgent.prepTips(prof, planCtx(pick.d), pick.h) : [],
    };
  }
  // nothing good: say what is in the way at the least bad hour
  const least = top([...today, ...tomorrow].filter((r) => !r.unsafe)) || top(today) || null;
  return {
    ...plan,
    when: null,
    score: least ? least.score : 0,
    label: S.next.length ? "No good slot today or tomorrow" : "No good slot left today",
    flags: least ? least.flags : [],
    why: least && least.flags.length ? least.flags.join(" · ") : "The forecast does not suit it.",
  };
}
/* one line per hobby for the chat and the AI */
function planText(k) {
  const p = hobbyPlan(k);
  return `${p.label}${p.when && p.when !== "any" && p.flags.length ? ` (${p.flags.join(", ")})` : ""}`;
}
function alerts() {
  const out = [],
    now = nowH();
  S.hours.forEach((x) => {
    if (
      x.h >= now &&
      x.h <= now + 8 &&
      road(x) === "High" &&
      !out.some((o) => o.k == "r")
    )
      out.push({
        k: "r",
        type: "bad",
        x: `High road risk around ${x.h}:00: ${(roadInfo(x.h).reasons[0] || `${x.temp}°C, ${x.precip} mm`).replace(/^./, (c) => c.toLowerCase())}. Leave earlier or avoid unnecessary trips.`,
      });
  });
  const snow = S.hours.find((x) => x.h >= now && x.code >= 71 && x.code <= 77);
  if (snow) out.push({ k: "w", type: "warn", x: `Snowfall expected from ${snow.h}:00.` });
  const drop = S.hours.find(
    (x) => x.h > now && S.hours[now].temp - x.temp >= 4,
  );
  if (drop)
    out.push({
      k: "t",
      type: "warn",
      x: `Temperature drops ${S.hours[now].temp - drop.temp}°C by ${drop.h}:00.`,
    });
  // bad weather ahead: suggest an indoor hobby (the user's own if they have one)
  const wet = S.hours.find((x) => x.h >= now && x.h <= now + 8 && (x.precip > 0 || x.code >= 95));
  if (wet) {
    const mine = Object.keys(S.hobbies).filter((k) => S.hobbies[k] && isIndoor(k));
    const ideas = mine.length ? mine.slice(0, 2) : ["reading", "board games"];
    out.push({
      k: "i",
      tip: true,
      type: "tip",
      x: `${wet.code >= 71 && wet.code <= 77 ? "Snow" : "Rain"} around ${wet.h}:00: a cosy time for ${ideas.join(" or ")}.`,
    });
  }
  // today's upcoming tasks: a conflict, or slippery (Moderate) roads right when you travel
  S.tasks.forEach((t) => {
    if (taskDay(t) !== 0 || taskPassed(t)) return;
    const r = taskScore(t);
    if (r.sc == null) return;
    if (r.sc < 70)
      out.push({
        k: "k",
        type: "bad",
        x: `“${t.t}” at ${taskTime(t)} conflicts with ${r.fl.join(", ")}. ${r.adv}`,
      });
    else {
      const info = roadInfo(t.h);
      if (info.level === "Moderate" && out.filter((o) => o.k === "m").length < 2)
        out.push({
          k: "m",
          type: "warn",
          x: `Slippery roads around “${t.t}” at ${taskTime(t)}${info.reasons.length ? `: ${info.reasons[0].replace(/^./, (c) => c.toLowerCase())}` : ""}. ${r.tip || ""}`.trim(),
        });
    }
  });
  return out;
}

/* ---------- CHATBOT ---------- */
function ctx() {
  return (
    `Location: ${LOC.name}. Hourly (h,temp C,precip mm,wind m/s,road): ` +
    S.hours
      .filter((x) => x.h >= 7 && x.h <= 21)
      .map((x) => `${x.h}:${x.temp},${x.precip},${x.wind},${road(x)}`)
      .join("; ") +
    `. Tasks: ` +
    S.tasks
      .filter((t) => !taskPassed(t))
      .map((t) => `${t.t}@${taskDay(t) === 1 ? "tomorrow " : ""}${taskTime(t)} (${t.mode}) score ${taskScore(t).sc ?? "n/a"}`)
      .join("; ") +
    `. Hobbies: ${Object.keys(S.hobbies)
      .filter((k) => S.hobbies[k])
      .map((k) => `${k} (${planText(k)})`)
      .join(", ")}.` +
    ` Future interests (not possible here or now): ${
      S.future.map((f) => `${f.name} (${f.reason})`).join("; ") || "none"
    }.` +
    roadCtx()
  );
}
/* what the AI should know about the roads: reasons, real measurements and Fintraffic's forecast */
function roadCtx() {
  const rn = roadNow();
  const st = S.rd && S.rd.station;
  let t = ` Road now: ${rn.level}${rn.reasons.length ? " (" + rn.reasons.join("; ") + ")" : ""}.`;
  if (rn.measured)
    t += ` Measured at ${S.rd.meta.station.name}: ${st.state || "?"}, road surface ${st.road}°C, grip ${st.friction ?? "?"}.`;
  const risky = S.hours
    .filter((x) => x.h > nowH() && road(x) !== "Low")
    .slice(0, 4)
    .map((x) => `${x.h}:00 ${road(x)} (${roadInfo(x.h).reasons.join("; ")})`);
  if (risky.length) t += ` Risky road hours ahead: ${risky.join("; ")}.`;
  const f = S.rd && S.rd.forecasts && S.rd.forecasts[0];
  if (f) t += ` Fintraffic forecast for ${f.name}: ${f.rows.map((r) => `${r.label} ${r.condition}${r.why ? " (" + r.why + ")" : ""}`).join(", ")}.`;
  return t;
}
function localReply(q) {
  q = q.toLowerCase();
  const m = q.match(/(\d{1,2})\s*(am|pm|:00)?/);
  let h = null;
  if (m) {
    h = +m[1];
    if (m[2] === "pm" && h < 12) h += 12;
    if (h > 23) h = null;
  }
  const custom = Object.keys(S.prof).find((k) => q.includes(k));
  const hobby =
    custom ||
    [
    "running",
    "run",
    "cycling",
    "bike",
    "cycle",
    "photo",
    "read",
  ].find((k) => q.includes(k));
  if (/road|ice|icy|slippery|drive|driving/.test(q)) {
    const hr = h ?? nowH(),
      x = S.hours[hr];
    const info = hr === nowH() ? roadNow() : roadInfo(hr);
    const mode = /\b(bike|cycl)/.test(q) ? "bike" : /\b(walk|foot)/.test(q) ? "walk" : "car";
    return (
      `Road risk at ${hr}:00 is ${info.level} (${x.temp}°C, ${x.precip} mm precipitation)` +
      (info.measured ? ", measured at a road station" : "") +
      "." +
      (info.reasons.length ? ` Why: ${info.reasons.join("; ")}.` : "") +
      ` ${roadAdvice(hr, info)[mode]}`
    );
  }
  if (/best time|when/.test(q) && hobby) {
    const k = custom
      ? custom
      : /run/.test(q)
      ? "running"
      : /bike|cycl/.test(q)
        ? "cycling"
        : /photo/.test(q)
          ? "photography"
          : "reading";
    const p = hobbyPlan(k);
    return `${cap(k)}: ${p.label}${p.score != null && p.when !== "any" ? ` (fit ${p.score}%)` : ""}. ${p.why}${p.tips.length ? ` Bring ${p.tips.join(", ")}.` : ""}`;
  }
  if (/bike|cycle|ride|walk|campus|errand/.test(q)) {
    const hh = h ?? 9,
      x = S.hours[hh],
      t = { t: "trip", h: hh, mode: /walk/.test(q) ? "walk" : "bike" },
      r = taskScore(t);
    return `At ${hh}:00 it will be ${x.temp}°C with ${x.precip} mm precipitation and road risk ${road(x)}. Score ${r.sc}/100. ${r.sc >= 70 ? "Yes, looks fine." : "Not ideal: " + r.fl.join(", ") + ". " + r.adv}`;
  }
  if (/rain|snow|umbrella|weather|temperature|cold/.test(q)) {
    const x = S.hours[h ?? nowH()];
    return `${h ?? nowH()}:00: ${x.temp}°C, ${x.precip} mm, wind ${x.wind} m/s.`;
  }
  if (/task|schedule|plan/.test(q)) {
    const left = S.tasks.filter((t) => !taskPassed(t));
    if (!left.length) return "No tasks left. Say “add a task” to plan one.";
    return left
      .map((t) => {
        const r = taskScore(t);
        return `${taskDay(t) === 1 ? "Tomorrow " : ""}${taskTime(t)} ${t.t}: ${r.sc == null ? "no forecast yet" : r.sc + "/100"}. ${r.adv}`;
      })
      .join("\n");
  }
  return "I can answer about biking or walking at a time, road conditions, best hobby windows, and your tasks.";
}
/* ---------- ADD TASKS / HOBBIES THROUGH CHAT ---------- */
/* The app (not the AI model) does the adding, so it really happens.
   If details are missing, handleAdd() asks for them one at a time. */
const TIME_RE =
  /(?:\b(?:at|around)\s+)?\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b(?:at|around)\s+\d{1,2}(?::\d{2})?\b|\b\d{1,2}:\d{2}\b/gi;
const MODE_RE = /\b(?:by|using|via|with|on)\s+(?:a\s+)?(?:bike|bicycle|car|foot)\b/gi;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const yn = (s) =>
  /^\s*(y|yes|yeah|yep|yup|sure|definitely|it does)\b/i.test(s)
    ? true
    : /^\s*(n|no|nope|nah|not really|not)\b/i.test(s)
      ? false
      : null;

function parseHour(s, loose) {
  let m = s.match(/\b(\d{1,2})(?::\d{2})?\s*(am|pm)\b/i);
  if (m) {
    let h = +m[1] % 12;
    if (m[2].toLowerCase() === "pm") h += 12;
    return h;
  }
  m = s.match(/\b(\d{1,2}):(\d{2})\b/);
  if (m && +m[1] < 24) return +m[1];
  m = s.match(/\bat\s+(\d{1,2})\b/i);
  if (m && +m[1] < 24) return +m[1];
  if (loose) {
    m = s.replace(/\b(?:today|tomorrow)\b/gi, " ").match(/^\s*(\d{1,2})\s*(?:o'?clock|h)?\s*$/i);
    if (m && +m[1] < 24) return +m[1];
    if (/\bnoon\b/i.test(s)) return 12;
    if (/\bmorning\b/i.test(s)) return 8;
    if (/\bafternoon\b/i.test(s)) return 15;
    if (/\bevening\b/i.test(s)) return 18;
    if (/\b(night|tonight)\b/i.test(s)) return 20;
  }
  return null;
}
/* minutes of a time like 17:30 or 5:45pm (0 when there are none) */
function parseMin(s) {
  const m = s.match(/\b\d{1,2}[:.](\d{2})\b/);
  return m && +m[1] < 60 ? +m[1] : 0;
}
const parseTomorrow = (s) => /\btomorrow\b/i.test(s);
function parseMode(s) {
  if (/\b(bike|biking|cycle|cycling|bicycle)\b/i.test(s)) return "bike";
  if (/\b(walk|walking|foot)\b/i.test(s)) return "walk";
  if (/\b(car|drive|driving)\b/i.test(s)) return "car";
  return null;
}
function cleanTask(s) {
  s = s
    .replace(TIME_RE, " ")
    .replace(MODE_RE, " ")
    .replace(/\b(?:today|tomorrow)\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:,.-]+/, "")
    .replace(/^(?:called|named|to|for)\s+/i, "")
    .replace(/\s+(?:at|around|by|on|for)$/i, "")
    .replace(/[\s:,.-]+$/, "")
    .trim();
  return cap(s.slice(0, 40));
}
function cleanHobby(s) {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, "")
    .replace(/^\s*(?:called|named)\s+/, "")
    .replace(/^(?:a|an|the|my|new)\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30);
}
function profFit(p, x) {
  let s = 100;
  if (p.out) {
    if (x.precip > 0) s -= p.rain ? 45 : 10;
    if (x.wind >= 8) s -= p.wind ? 25 : 5;
    if (x.temp < p.minT) s -= 40;
  } else {
    s = 70 + (x.precip > 0 ? 15 : 0) + (x.temp < -5 ? 10 : 0);
  }
  if (p.time) {
    if (x.h < p.time[0] || x.h > p.time[1]) s -= 35;
  } else if (x.h < 7 || x.h > 21) s -= 20;
  return Math.max(0, Math.min(100, s));
}

function addIntent(q) {
  let m;
  if (
    (m = q.match(
      /\badd\s+(.+?)\s+(?:as\s+(?:a\s+|my\s+|new\s+)*hobby|to\s+(?:my\s+)?hobb(?:y|ies)(?:\s+list)?)\b/i,
    ))
  )
    return { type: "hobby", rest: m[1] };
  if ((m = q.match(/\b(?:add|create|new)\b.*?\bhobby\b\s*(.*)$/i)))
    return { type: "hobby", rest: m[1] };
  if (
    (m = q.match(
      /\badd\s+(.+?)\s+(?:as\s+(?:a\s+|my\s+|new\s+)*task|to\s+(?:my\s+)?(?:tasks?|task list|schedule))\b/i,
    ))
  )
    return { type: "task", rest: m[1] };
  if ((m = q.match(/\b(?:add|create|new|schedule)\b.*?\btask\b\s*(.*)$/i)))
    return { type: "task", rest: m[1] };
  if ((m = q.match(/\bremind me to\s+(.+)$/i)))
    return { type: "task", rest: m[1] };
  return null;
}

/* returns a reply string if the message was part of adding something, else null */
function handleAdd(q) {
  if (S.flow && /^\s*(cancel|stop|never ?mind|forget it|quit)\b/i.test(q)) {
    S.flow = null;
    S.quick = [];
    return "OK, cancelled. Nothing was added.";
  }
  if (S.flow) return S.flow.type === "task" ? stepTask(q) : stepHobby(q);
  const it = addIntent(q);
  if (!it) return null;
  return it.type === "task" ? startTask(it.rest) : startHobby(it.rest);
}

/* ----- tasks: need name, hour, transport mode ----- */
function startTask(rest) {
  S.flow = {
    type: "task",
    d: { t: cleanTask(rest), h: parseHour(rest), m: parseMin(rest), mode: parseMode(rest), tomorrow: parseTomorrow(rest) },
  };
  return nextTask();
}
function nextTask() {
  const d = S.flow.d;
  if (!d.t) {
    S.quick = [];
    return "Sure! What should the task be called?";
  }
  if (d.h == null) {
    S.quick = ["8:00", "12:00", "16:30", "Tomorrow 9:00"];
    return `What time is “${d.t}”? (for example 9, 5pm, 17:30 or tomorrow 8:15)`;
  }
  if (!d.mode) {
    S.quick = ["Bike", "Walk", "Car"];
    return `How will you do “${d.t}”: bike, walk or car?`;
  }
  const t = { t: d.t, h: d.h, m: d.m || 0, mode: d.mode, day: dayKey(d.tomorrow ? 1 : 0) };
  S.tasks.push(t);
  sortTasks();
  saveTasks();
  S.flow = null;
  S.quick = [];
  const r = taskScore(t);
  const when = `${d.tomorrow ? "tomorrow " : ""}at ${taskTime(t)} (${t.mode})`;
  if (r.sc == null) return `Added task “${t.t}” ${when}. ${r.adv}`;
  return `Added task “${t.t}” ${when}. Weather score ${r.sc}/100. ${r.adv}`;
}
function stepTask(q) {
  const d = S.flow.d;
  if (!d.t) {
    d.t = cleanTask(q);
    if (!d.t) return "Please give the task a name (or say cancel).";
    d.h ??= parseHour(q);
    if (d.h != null) d.m = parseMin(q);
    d.mode ??= parseMode(q);
    d.tomorrow = d.tomorrow || parseTomorrow(q);
  } else if (d.h == null) {
    d.h = parseHour(q, true);
    if (d.h == null)
      return "I didn't catch a time. Try 9, 5pm or 17:30 (or say cancel).";
    d.m = parseMin(q);
    d.tomorrow = d.tomorrow || parseTomorrow(q);
    d.mode ??= parseMode(q);
  } else if (!d.mode) {
    d.mode = parseMode(q);
    if (!d.mode) return "Please answer bike, walk or car (or say cancel).";
  }
  return nextTask();
}

/* ----- hobbies: the feasibility agent checks them against the location ----- */
function startHobby(rest) {
  S.flow = { type: "hobby", d: {}, step: "name" };
  let name = cleanHobby(rest);
  // “add this as a hobby” with nothing on offer: ask which hobby instead of adding one called “this”
  if (/^(it|this|that|them|these|those|this one|that one|one|something|a hobby)$/.test(name)) name = "";
  if (name) {
    const done = setHobbyName(name);
    if (done) return done;
    return beginHobbyCheck(name);
  }
  return nextHobby();
}
function setHobbyName(name) {
  if (Object.hasOwn(S.hobbies, name)) {
    const was = S.hobbies[name];
    S.hobbies[name] = true;
    saveHobbies();
    S.flow = null;
    S.quick = [];
    return was
      ? `“${name}” is already one of your hobbies.`
      : `“${name}” was switched off, so I turned it back on.`;
  }
  S.flow.d.name = name;
  S.flow.step = "check";
  return null;
}
/* Known hobby -> agent. Unknown hobby -> ask the AI to classify it. No AI -> the old question flow. */
async function beginHobbyCheck(name) {
  const known = HobbyAgent.lookup(name);
  if (known) {
    S.flow = null;
    S.quick = [];
    return checkAndFile(known, name);
  }
  const ai = await classifyHobby(name);
  if (ai) {
    S.flow = null;
    S.quick = [];
    return checkAndFile(ai, name);
  }
  S.flow.step = "out";
  return (
    `I have no reference data for “${name}”, so I'll ask a few questions instead.\n` +
    nextHobby()
  );
}
function nextHobby() {
  const f = S.flow,
    d = f.d;
  if (f.step === "name") {
    S.quick = [];
    return "Sure! What is the hobby called?";
  }
  if (f.step === "out") {
    S.quick = ["Outdoors", "Indoors"];
    return `Is ${d.name} done outdoors or indoors?`;
  }
  if (f.step === "place") {
    S.quick = ["Sea or coast", "Lake or river", "Ski slopes", "Trails or parks", "Nothing special"];
    return `Does ${d.name} need a particular place nearby?`;
  }
  if (f.step === "rain") {
    S.quick = ["Yes", "No"];
    return `Do rain or snow put you off ${d.name}?`;
  }
  if (f.step === "wind") {
    S.quick = ["Yes", "No"];
    return "Does strong wind bother you?";
  }
  if (f.step === "cold") {
    S.quick = ["Any temperature", "0", "-5", "-10"];
    return "What is the coldest temperature (°C) you would still do it in? Say a number like -5, or “any”.";
  }
  S.quick = ["Morning", "Afternoon", "Evening", "Any time"];
  return "When do you like to do it: morning, afternoon, evening or any time?";
}
function parsePlace(q) {
  if (/\b(nothing|none|anywhere|any|no)\b/i.test(q)) return [];
  if (/\b(sea|coast|ocean|beach)/i.test(q)) return ["sea"];
  if (/\b(lake|river|water)/i.test(q)) return ["water"];
  if (/\b(ski|slope|mountain)/i.test(q)) return ["ski_alpine"];
  if (/\b(trail|park|forest|path|woods)/i.test(q)) return ["trail"];
  return null;
}
function stepHobby(q) {
  const f = S.flow,
    d = f.d;
  q = q.replace(/[−–]/g, "-");
  if (f.step === "check") return "Still checking, one moment.";
  if (f.step === "name") {
    const n = cleanHobby(q);
    if (!n) return "Please give the hobby a name (or say cancel).";
    return setHobbyName(n) || beginHobbyCheck(n);
  }
  if (f.step === "out") {
    if (/\b(indoors?|inside|home)\b/i.test(q)) {
      d.out = false;
      d.geo = [];
      f.step = "time";
    } else if (/\b(outdoors?|outside)\b/i.test(q)) {
      d.out = true;
      f.step = "place";
    } else return "Please answer outdoors or indoors (or say cancel).";
  } else if (f.step === "place") {
    const g = parsePlace(q);
    if (g == null)
      return "Please answer: sea or coast, lake or river, ski slopes, trails or parks, or nothing special (or say cancel).";
    d.geo = g;
    f.step = "rain";
  } else if (f.step === "rain" || f.step === "wind") {
    const v = yn(q);
    if (v == null) return "Yes or no, please (or say cancel).";
    d[f.step] = v;
    f.step = f.step === "rain" ? "wind" : "cold";
  } else if (f.step === "cold") {
    if (/\b(any|no limit|don'?t mind|doesn'?t matter)/i.test(q)) d.minT = -99;
    else {
      const m = q.match(/-?\d+/);
      if (!m) return "Please give a number like -5, or say “any” (or cancel).";
      d.minT = +m[0];
    }
    f.step = "time";
  } else {
    if (/\b(any|whenever|no preference|doesn'?t matter)/i.test(q)) {
      d.time = null;
      d.label = "any time of day";
    } else if (/\bmorning/i.test(q)) {
      d.time = [6, 11];
      d.label = "mornings";
    } else if (/\bafternoon|\bnoon/i.test(q)) {
      d.time = [12, 17];
      d.label = "afternoons";
    } else if (/\bevening|\bnight/i.test(q)) {
      d.time = [17, 22];
      d.label = "evenings";
    } else return "Please answer morning, afternoon, evening or any time (or say cancel).";
    return finishHobby();
  }
  return nextHobby();
}
/* Interview finished: turn the answers into a profile and let the agent check it like any other hobby. */
function finishHobby() {
  const d = S.flow.d;
  const p = {
    out: d.out,
    rain: !!d.rain,
    wind: !!d.wind,
    minT: d.minT ?? -99,
    time: d.time ?? null,
  };
  const cold = p.minT > -99 ? p.minT : null;
  const profile = {
    id: "custom:" + d.name.replace(/\s/g, "-"),
    names: [d.name],
    kind: !d.out ? "indoor" : d.geo && d.geo.length ? "nature" : "trail",
    outdoor: !!d.out,
    geo: d.geo || [],
    geoMode: "all",
    // the temperature limit also decides the season: months whose mean air temperature is below it are out
    season: d.out && cold != null ? { minT: cold } : null,
    limits: d.out
      ? { rain: p.rain, maxWind: p.wind ? 8 : 14, maxGust: 18, minT: cold, daylight: true }
      : {},
    strenuous: false,
    checks: [],
    custom: true,
    source: "interview",
  };
  S.flow = null;
  S.quick = [];
  return checkAndFile(profile, d.name, { p, label: d.label });
}

/* ---------- HOBBY FEASIBILITY AGENT: glue between chat, forecast and js/hobbyAgent.js ---------- */
function monthH() {
  return S.off == null
    ? new Date().getMonth()
    : new Date(Date.now() + S.off * 1000).getUTCMonth();
}
/* One shared, cached context per location (map data, climate, UV/air/wave data); re-evaluated against the live forecast. */
async function hobbyContext() {
  if (LOC.lat == null || !S.hours.length)
    throw new Error("no location or forecast yet");
  const key = LOC.lat.toFixed(2) + "," + LOC.lon.toFixed(2);
  const h = S.hctx;
  if (!(h && h.key === key && h.hours === S.hours && Date.now() - h.t < 600000)) {
    S.hctx = {
      key,
      hours: S.hours,
      t: Date.now(),
      p: HobbyAgent.loadContext({
        lat: LOC.lat,
        lon: LOC.lon,
        place: LOC.name,
        hours: S.hours,
        road,
        fetchJson,
        store: HFA_STORE,
      }),
    };
  }
  const c = await S.hctx.p;
  S.hctx.val = c; // ready for the Hobbies tab (gusts, UV, air quality, map data), which cannot wait
  c.month = monthH();
  c.hour = nowH();
  c.place = LOC.name;
  return c;
}
function toProf(profile) {
  const L = profile.limits || {};
  return {
    out: profile.outdoor,
    rain: !!L.rain,
    wind: (L.maxWind ?? 99) <= 9,
    minT: L.minT ?? -99,
    time: null,
  };
}
function saveFuture() {
  try {
    localStorage.setItem(FUT_KEY, JSON.stringify(S.future));
  } catch (e) {}
}
function fileHobby(r, profile, name, p) {
  S.future = S.future.filter((f) => f.id !== profile.id && f.name !== name);
  if (r.active) {
    S.hobbies[name] = true;
    S.prof[name] = p || toProf(profile);
    S.hnote[name] = r.note;
    S.hprofile[name] = profile;
    saveHobbies();
  } else {
    S.future.push({
      id: profile.id,
      name,
      kind: profile.kind,
      profile: profile.custom ? profile : null,
      status: r.status,
      reason: r.reason,
      when: r.when,
      savedPlace: LOC.name,
      lat: LOC.lat,
      lon: LOC.lon,
      ready: false,
      checked: Date.now(),
    });
  }
  saveFuture();
}
async function checkAndFile(profile, name, opts = {}) {
  if (LOC.lat == null || !S.hours.length)
    return "I need your location and today's forecast first. Choose a location, then add the hobby again.";
  const c = await hobbyContext();
  const r = HobbyAgent.evaluate(profile, c);
  const known = new Set([
    ...Object.keys(S.hobbies),
    ...S.future.map((f) => f.name),
    name,
  ]);
  const alts =
    r.status === "feasible"
      ? []
      : HobbyAgent.recommend(c, { exclude: known, like: profile });
  fileHobby(r, profile, name, opts.p);
  S.quick = alts.map((a) => `Add ${a.name} as a hobby`);
  S.offer = offerFrom(alts);
  const style = persona() ? persona().style : "detailed";
  const txt = HobbyAgent.explain(r, { name: cap(name), place: LOC.name, alts, style });
  return voiced(txt + aiSourceNote(profile, style));
}
/* For hobbies the AI classified: say where the description came from, so the user knows to double-check it. */
function aiSourceNote(profile, style) {
  if (profile.source !== "ai" || style === "concise") return "";
  return (
    "\n" +
    voice(
      profile.ref
        ? `(I classified this hobby from general knowledge and the Wikipedia article “${profile.ref.title}”, so double-check the requirements.)`
        : "(I classified this hobby from general knowledge, so double-check the requirements.)",
    )
  );
}
/* Asked, not added: “Is surfing possible here?” */
const FEAS_RE =
  /\b(feasible|possible|available|doable|realistic)\b|\b(near|around)\s+(me|here)\b|\bwhere can i\b/i;
function feasibilityIntent(q) {
  if (!FEAS_RE.test(q)) return null;
  const profile = HobbyAgent.lookup(q);
  return profile ? { profile } : null;
}
async function answerFeasibility(profile, asked) {
  const name = asked || profile.names[0];
  if (LOC.lat == null || !S.hours.length)
    return "I need your location and today's forecast first.";
  const c = await hobbyContext();
  const r = HobbyAgent.evaluate(profile, c);
  const alts =
    r.status === "feasible"
      ? []
      : HobbyAgent.recommend(c, { exclude: new Set(Object.keys(S.hobbies)), like: profile });
  // “yes” now adds the hobby that was asked about; a name or “the first one” picks an alternative
  S.offer = offerFrom(alts, { name, id: profile.id });
  const style = persona() ? persona().style : "detailed";
  return voiced(
    HobbyAgent.explain(r, { name: cap(name), place: LOC.name, alts, mode: "query", style }) + aiSourceNote(profile, style),
  );
}
/* Hobbies outside the catalogue: the AI only classifies the hobby; the verdict still comes from real data. */
/* AI-built hobby cards are saved in the browser, so each unknown hobby costs one AI call, ever. */
const CARD_KEY = "hobbyCards.v1";
function savedCards() {
  try {
    const v = JSON.parse(localStorage.getItem(CARD_KEY));
    return v && typeof v === "object" ? v : {};
  } catch (e) {
    return {};
  }
}
/* Wikipedia's intro on the hobby, so the AI classifies from real text rather than memory alone.
   Optional: any failure (offline, slow, no article) just means the AI classifies without it. */
async function wikiLookup(name) {
  try {
    return HobbyAgent.parseWiki(await fetchJson(HobbyAgent.buildWikiUrl(name), 5000));
  } catch (e) {
    return null;
  }
}
async function classifyHobby(name) {
  const key = name.toLowerCase().trim();
  const saved = savedCards()[key];
  if (saved && saved.id) return saved;
  if (!PROXY) return null;
  const wiki = await wikiLookup(name);
  try {
    // the model now and then replies with nothing usable (empty or not JSON): ask once more before giving up
    let profile = null;
    for (let i = 0; i < 2 && !profile; i++) {
      const txt = await callModel(HobbyAgent.classifyMessages(name, wiki), 15000, { temperature: 0 });
      profile = HobbyAgent.sanitizeProfile(HobbyAgent.extractJson(txt), name);
    }
    if (profile && wiki) profile.ref = { title: wiki.title, url: wiki.url };
    if (profile) {
      const all = savedCards();
      all[key] = profile;
      try {
        localStorage.setItem(CARD_KEY, JSON.stringify(all));
      } catch (e) {}
    }
    return profile;
  } catch (e) {
    return null;
  }
}
/* Future interests are re-checked whenever the location or forecast reloads. */
async function recheckFuture(announce = true) {
  if (!S.future.length || LOC.lat == null || !S.hours.length) return;
  let c;
  try {
    c = await hobbyContext();
  } catch (e) {
    return;
  }
  S.future.forEach((f) => {
    const profile = HobbyAgent.byId(f.id) || f.profile;
    if (!profile) return;
    const r = HobbyAgent.evaluate(profile, c);
    f.status = r.status;
    f.reason = r.active ? "Possible here now." : r.reason;
    f.when = r.when;
    f.ready = r.active;
    f.checked = Date.now();
    if (f.ready && announce && !f.notified) {
      f.notified = true;
      // catalogue hobbies can be added with a plain “yes”; custom ones go through the Hobbies tab
      const easy = !!HobbyAgent.byId(f.id);
      if (easy) S.offer = { main: { name: f.name, id: f.id }, items: [] };
      S.chat.push({
        r: "a",
        x: voice(
          `Good news: ${f.name} is now possible near ${LOC.name}. ` +
            (easy ? "Say “yes” to add it, or use the Hobbies tab." : "Open the Hobbies tab to add it."),
        ),
      });
    }
  });
  saveFuture();
  render();
}
function futureToHobby(i) {
  const f = S.future[i];
  if (!f) return;
  const profile = HobbyAgent.byId(f.id) || f.profile;
  S.hobbies[f.name] = true;
  S.prof[f.name] = profile ? toProf(profile) : { out: true, rain: true, wind: false, minT: -99, time: null };
  S.hnote[f.name] = "";
  if (profile) S.hprofile[f.name] = profile;
  saveHobbies();
  S.future.splice(i, 1);
  saveFuture();
  render();
}

/* ---------- CHAT SENDING ---------- */
async function callModel(messages, ms = 20000, extra = {}) {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), ms);
  try {
    const chatUrl =
      location.protocol.startsWith("http")
        ? "/chat"
        : "http://localhost:3000/chat";
    const r = await fetch(chatUrl, {
      method: "POST",
      signal: c.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: S.model, messages, ...extra }),
    });
    const responseText = await r.text();
    let j;
    try {
      j = JSON.parse(responseText);
    } catch {
      throw new Error(`AI proxy returned non-JSON data (HTTP ${r.status})`);
    }
    if (!r.ok)
      throw new Error(
        ((j.error && j.error.message) ||
          j.error ||
          j.code ||
          "request rejected") +
          " (HTTP " +
          r.status +
          ")",
      );
    return j.choices[0].message.content;
  } finally {
    clearTimeout(timer);
  }
}
function scrollChat() {
  const c = $(".chat");
  if (c) c.scrollTop = c.scrollHeight;
}
/* x is a string, or a promise of one (the feasibility check takes a moment) */
async function reply(x) {
  const m = { r: "a", x: voice(x) };
  if (x && typeof x.then === "function") {
    m.x = voice("Checking this for " + (LOC.name || "your location") + "…");
    m.typing = true;
    S.chat.push(m);
    render();
    scrollChat();
    try {
      m.x = voice(await x);
    } catch (e) {
      S.flow = null;
      S.quick = [];
      m.x = voice("Sorry, the check failed: " + e.message);
    }
    m.typing = false;
  } else S.chat.push(m);
  render();
  scrollChat();
}
async function ask(q) {
  if (S.busy) return;
  S.busy = true;
  try {
    await askInner(q);
  } finally {
    S.busy = false;
  }
}
async function askInner(q) {
  S.chat.push({ r: "u", x: q });
  render();
  await answer(q);
}

/* ---------- SHORT REPLIES TO AN OFFER ----------
   When the assistant suggests hobbies (alternatives, “Is surfing possible here?”, “Good news: …”), it remembers
   them in S.offer for ONE message, so “okay”, “the second one”, “cooking” or “all of them” can act on it.
   Nothing is ever added without a matching offer, and an unclear reply asks instead of guessing. */
const YES_WORDS =
  "yes|yeah|yep|yup|ya|sure|ok|okay|okey|alright|all right|do it|do this|do that|add it|add this|add that|add them|add those|go ahead|go for it|sounds good|let'?s do it|let'?s go|why not|please do";
const YES_RE = new RegExp(`\\b(${YES_WORDS})\\b`, "i");
const FILLER_RE =
  /\b(please|then|just|the|it|this|that|one|as a hobby|as hobby|to my hobbies|for me|thanks|thank you|great|perfect|nice|cool|good|awesome|fine|add|me)\b/gi;
const NO_RE = /^\s*(no|nah|nope|not now|no thanks|maybe later|skip|never ?mind|forget it)\b/i;
const ALL_RE = /\b(all( of them| three| two)?|both( of them)?|every ?one|each of them)\b/i;
const SOFT_RE = /\b(yes|yeah|sure|ok|okay|like|love|want|try|sounds|fun|let'?s|thing|one)\b/i;
function ordinal(q, n) {
  if (/\b(first|1st)\b/i.test(q)) return 0;
  if (/\b(second|2nd)\b/i.test(q)) return 1;
  if (/\b(third|3rd)\b/i.test(q)) return 2;
  if (/\blast\b/i.test(q)) return n - 1;
  const m = q.match(/^\s*(?:number\s*|#|no\.?\s*)?([1-9])\s*[.!]?\s*$/i); // just “2”
  return m ? +m[1] - 1 : null;
}
const orList = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " or " + a[a.length - 1]);
function offerReply(q, offer) {
  const all = offer.main ? [offer.main, ...offer.items] : offer.items;
  if (NO_RE.test(q)) {
    S.quick = [];
    return "OK, I won't add anything.";
  }
  const yes = YES_RE.test(q);
  const short = q.trim().split(/\s+/).length <= 5 && !q.includes("?");
  // “okay, add this” / “yes please”: nothing left once the yes-words and filler are removed
  const pureYes =
    yes &&
    !q
      .toLowerCase()
      .replace(new RegExp(`\\b(${YES_WORDS})\\b`, "gi"), " ")
      .replace(FILLER_RE, " ")
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .trim();
  let pick = null;
  if ((yes || short) && ALL_RE.test(q)) pick = all;
  else if (yes || short) {
    const n = ordinal(q, offer.items.length);
    const p = HobbyAgent.lookup(q);
    const named = (p && all.find((i) => i.id === p.id)) || all.find((i) => q.toLowerCase().includes(i.name));
    if (n != null && offer.items[n]) pick = [offer.items[n]];
    else if (named) pick = [named];
    else if (pureYes) {
      if (offer.main) pick = [offer.main];
      else if (offer.items.length === 1) pick = offer.items;
      else {
        S.offer = offer; // still open: the answer to this question picks from it
        S.quick = [...offer.items.map((i) => cap(i.name)), "All of them"];
        return `Which one: ${orList(offer.items.map((i) => i.name))}?`;
      }
    }
  }
  return pick ? addHobbies(pick.map((i) => i.name)) : null;
}
/* vague replies (“sure, the drawing thing sounds fun”): the AI may only choose among the offered items */
async function offerByModel(q, offer) {
  const all = offer.main ? [offer.main, ...offer.items] : offer.items;
  try {
    const txt = await callModel(
      [
        {
          role: "system",
          content:
            `The assistant offered to add these hobbies: ${JSON.stringify(all.map((i) => i.name))}. ` +
            'Decide which of them the user\'s reply asks to add. Reply with ONLY a JSON object {"pick": [...]} using names exactly from that list; use [] if the reply does not clearly accept any.',
        },
        { role: "user", content: q },
      ],
      10000,
      { temperature: 0 },
    );
    const j = HobbyAgent.extractJson(txt);
    const names = j && Array.isArray(j.pick) ? j.pick.filter((n) => all.some((i) => i.name === n)) : [];
    return names.length ? addHobbies(names) : null;
  } catch (e) {
    return null;
  }
}
async function addHobbies(names) {
  const out = [];
  for (const n of names) out.push(voice(await startHobby(n)));
  return voiced(out.join("\n\n"));
}
function offerFrom(alts, main) {
  const items = alts.map((a) => ({ name: a.name, id: a.id }));
  return main || items.length ? { main: main || null, items } : null;
}

/* ---------- “I want to try drawing” … “ok add it” ----------
   Interest in a hobby runs the real check (which offers the hobby, so “yes” works). Separately, the last hobby
   mentioned in the chat (by the user, or by the AI if it named exactly one) is remembered for two messages,
   so “add it” knows what “it” is. */
const INTEREST_RE =
  /\b(?:i(?:'d| would)? (?:really )?(?:like|love|want) to (?:try|start|learn|do|get into|take up|pick up|begin)|i want to (?:try|start|learn|do|get into|take up)|i(?:'m| am) (?:thinking (?:about|of)|interested in|into|keen on|curious about)|thinking (?:about|of)|i (?:might|could|should|may) (?:try|start|take up|get into)|let me try|maybe i(?:'ll| will)? (?:try|start))\s+(.+)$/i;
function interestIntent(q) {
  if (S.flow || q.includes("?")) return null;
  const m = q.match(INTEREST_RE);
  if (!m) return null;
  const rest = m[1]
    .replace(/[.!]+$/, "")
    .replace(/^(?:(?:to|doing|some|a|an|the|out|trying|starting|learning|learn|how to)\s+)+/i, "")
    .replace(/\s+(?:as a hobby|today|this week|this weekend|again|out|sometime|soon|someday|later)$/i, "")
    .trim();
  // “I want to try to bike to campus at 9” is a commute question, not a hobby
  if (!rest || /\b(campus|work|school|office|shop|store|at \d|\d{1,2}(:\d\d)?\s*(am|pm))\b/i.test(rest)) return null;
  const profile = HobbyAgent.lookup(rest);
  if (profile) return { profile, name: profile.names[0] };
  return rest.split(/\s+/).length <= 3 ? { profile: null, name: cleanHobby(rest) } : null;
}
async function answerInterest(it) {
  let profile = it.profile;
  if (!profile) profile = await classifyHobby(it.name); // saved card or one AI call; no AI = the question flow later
  if (profile) return answerFeasibility(profile, it.name);
  S.offer = { main: { name: it.name, id: null }, items: [] };
  return `Want me to add “${it.name}” as a hobby? Say “yes” and I'll ask a few questions about it.`;
}
const userTurns = () => S.chat.filter((m) => m.r === "u").length;
const isActiveHobby = (p) => Object.keys(S.hobbies).some((k) => S.hobbies[k] && (k === p.names[0] || (HobbyAgent.lookup(k) || {}).id === p.id));
function noteHobby(text, exactlyOne) {
  const all = HobbyAgent.findAll(text);
  if (exactlyOne && all.length !== 1) return false; // “a bike ride or a walk”: unclear which one “it” is
  const found = all.filter((p) => !isActiveHobby(p));
  if (!found.length) return false;
  S.lastHobby = { name: found[0].names[0], id: found[0].id, turn: userTurns() };
  return true;
}
const recentHobby = () => (S.lastHobby && userTurns() - S.lastHobby.turn <= 2 ? S.lastHobby : null);
// “ok add it”, “add this as a hobby”, “save it”, “track that one please”
const ADD_IT_RE =
  /^\s*(?:(?:ok|okay|yes|yeah|yep|sure|alright|so|then|please|great|cool)[\s,!.]*)*(?:add|save|track|keep)\s+(?:it|this|that|this one|that one|them)\b(?:\s+(?:as a hobby|as my hobby|to my hobbies|please|then|for me|too))*[\s.!]*$/i;

async function answer(q) {
  // an offer lasts for one message: used now or gone
  const offer = S.offer;
  S.offer = null;
  if (offer && !S.flow) {
    let r = offerReply(q, offer);
    if (r === null && PROXY && SOFT_RE.test(q) && !q.includes("?") && q.split(/\s+/).length <= 12)
      r = await offerByModel(q, offer);
    if (r !== null) {
      await reply(r);
      return;
    }
  }
  if (!S.flow && ADD_IT_RE.test(q)) {
    const h = recentHobby();
    S.lastHobby = null;
    if (h) {
      await reply(addHobbies([h.name]));
      return;
    }
    // “add this as a hobby” already says it is a hobby: the normal flow asks for its name
    if (!/\bhobb/i.test(q)) {
      S.quick = ["Add a hobby", "Add a task"];
      await reply("What would you like to add: a hobby or a task?");
      return;
    }
  }
  const interest = interestIntent(q);
  if (interest) {
    await reply(answerInterest(interest));
    return;
  }
  noteHobby(q, false); // “is drawing relaxing?” → drawing is “it” for the next two messages
  const added = handleAdd(q);
  if (added !== null) {
    await reply(added);
    const i = $("#ci");
    if (i && S.flow) i.focus();
    return;
  }
  const fq = feasibilityIntent(q);
  if (fq) {
    await reply(answerFeasibility(fq.profile));
    return;
  }
  const lv = leaveAnswer(q); // “When should I leave for campus?”
  if (lv) {
    await reply(lv);
    return;
  }
  const p = persona();
  let rep = null,
    err = "";
  const noted = recentHobby();
  // “typing…” bubble while the AI thinks; replaced in place by the answer
  const bubble = { r: "a", x: "", typing: true };
  S.chat.push(bubble);
  render();
  scrollChat();
  if (PROXY) {
    try {
      rep = await callModel([
        {
          role: "system",
          content:
            "You are a weather and commute assistant. Answer only from this context. " +
            (p ? p.prompt : "Be concise: 2-3 sentences.") +
            " You cannot add, change or remove tasks or hobbies yourself; never say you did. " +
            (noted
              ? `The user may want the hobby "${noted.name}". If they seem interested, tell them they can just say "yes" to add it (the app then checks it against their location). For tasks, they can say "add a task". `
              : 'To add something, the user can say "add a task", or name a hobby they want to try (for example "I want to try drawing"). ') +
            ctx(),
        },
        { role: "user", content: q },
      ]);
    } catch (e) {
      rep = null;
      err = e.name === "AbortError" ? "timed out" : e.message;
    }
  }
  // the AI named exactly one hobby (“…try painting!”): that is what “add it” means next
  if (rep && !noted) noteHobby(rep, true);
  // the AI was told “just say yes”, so make “yes” work
  const h = recentHobby();
  if (rep && h) S.offer = { main: { name: h.name, id: h.id }, items: [] };
  bubble.typing = false;
  bubble.x =
    rep ??
    voice(localReply(q)) +
      (PROXY ? "\n(The AI could not answer: " + err + ". Answered with the built-in logic.)" : "");
  render();
  scrollChat();
}

/* ---------- VIEWS ---------- */
const I = (name, cls) => Icons.svg(name, cls);
const attr = (s) => esc(s).replace(/"/g, "&quot;");
const MODE_ICON = { bike: "bike", walk: "walk", car: "car" };
const TABS = [
  ["home", "Today", "sun"],
  ["tasks", "Tasks", "check-square"],
  ["road", "Roads", "road"],
  ["hobby", "Hobbies", "star"],
  ["chat", "Chat", "chat"],
];
/* score ring (SVG): cyan when good, amber when so-so, pink when poor */
const fitCls = (p) => (p == null ? "none" : p >= 70 ? "good" : p >= 50 ? "care" : "bad");
function ring(p) {
  const r = 26,
    C = 2 * Math.PI * r,
    v = Math.max(0, Math.min(100, p || 0));
  return `<div class="ring ${fitCls(p)}"><svg viewBox="0 0 64 64" aria-hidden="true"><circle class="trk" cx="32" cy="32" r="${r}"/><circle class="val" cx="32" cy="32" r="${r}" stroke-dasharray="${((C * v) / 100).toFixed(1)} ${C.toFixed(1)}"/></svg><span>${p == null ? "–" : p}</span></div>`;
}
const card = (title, body, cls = "") =>
  `<section class="card${cls ? " " + cls : ""}">${title ? `<div class="lbl">${title}</div>` : ""}${body}</section>`;
const ALERT_ICON = { bad: "alert", warn: "alert", tip: "info", ok: "check-circle" };
function alertRow(type, text) {
  return `<div class="alert ${type}">${I(ALERT_ICON[type] || "info")}<span>${esc(text)}</span></div>`;
}
const fmtSun = (v) => (v == null ? "–" : hhmm(Math.floor(v), Math.round((v % 1) * 60) % 60));

/* ---------- Today ---------- */
function home() {
  const now = nowH();
  let d = S.selDay === 1 && S.next[S.sel] ? 1 : 0;
  let x = hoursOf(d)[S.sel];
  if (!x) {
    d = 0;
    x = S.hours[now];
  }
  const isNow = d === 0 && x.h === now;
  const rk = isNow ? roadNow().level : road(x);
  const when = isNow ? "Now" : `${d === 1 ? "Tomorrow" : "Today"} ${hhmm(x.h)}`;
  const dayInfo = d === 1 ? S.tom : S.day;
  const sun = sunOf(d);
  const hero = `<section class="hero">
   <div class="row sp"><button id="chg" class="place">${I("pin")}<span>${esc(LOC.name || "Your location")}</span></button><span class="when">${when}</span></div>
   <div class="row sp now"><div><div class="big">${x.temp}°</div><div class="desc">${Icons.describe(x.code)}</div></div><div class="wx">${Icons.weather(x.code, !isDark(x.h, d), "xl")}</div></div>
   <div class="meta">${x.feels != null ? `<span>Feels like ${x.feels}°</span>` : ""}${
     dayInfo && dayInfo.max != null ? `<span>H ${dayInfo.max}° · L ${dayInfo.min}°</span>` : ""
   }</div>
   <div class="stats">
    <span>${I("droplet")}${x.precip} mm${x.pop != null ? ` · ${x.pop}%` : ""}</span>
    <span>${I("wind")}${x.wind} m/s</span>
    <span>${I("road")}<b class="badge ${rk}">${rk}</b></span>
    ${sun ? `<span>${I("sunrise")}${fmtSun(sun.rise)}</span><span>${I("sunset")}${fmtSun(sun.set)}</span>` : ""}
   </div></section>`;
  // rolling 24 hours from now: the rest of today, then tomorrow
  const strip = [...S.hours.filter((h) => h.h >= now), ...S.next.filter((h) => h.h < now)];
  const hours = card(
    "NEXT 24 HOURS",
    `<div class="hrs">${strip
      .map((h, i) => {
        const hd = h.d === 1 ? 1 : 0;
        const wet = h.pop != null ? (h.pop >= 20 ? `${h.pop}%` : "") : h.precip > 0 ? `${h.precip}` : "";
        return `<button class="hr${h.h === x.h && hd === d ? " sel" : ""}${hd === 1 && h.h === 0 ? " midnight" : ""}" data-h="${h.h}" data-d="${hd}"><small>${i === 0 ? "Now" : hhmm(h.h)}</small>${Icons.weather(h.code, !isDark(h.h, hd))}<b>${h.temp}°</b><small class="pop">${wet}</small></button>`;
      })
      .join("")}</div>`,
  );
  const al = alerts();
  const alertsCard = card(
    "ALERTS",
    `<div class="alerts">${
      al.length
        ? al.map((a) => alertRow(a.type || (a.tip ? "tip" : "bad"), a.x)).join("")
        : alertRow("ok", "No alerts. Conditions look calm.")
    }</div>`,
  );
  return hero + yourDay() + hours + alertsCard;
}
/* the next task, the best hobby slot, the roads and tomorrow at a glance; each row opens its tab */
function yourDay() {
  const rows = [];
  const next = S.tasks.find((t) => taskDay(t) === 0 && !taskPassed(t));
  if (next) {
    const r = taskScore(next);
    rows.push([
      "tasks",
      MODE_ICON[next.mode] || "check-square",
      `${taskTime(next)} ${esc(next.t)}`,
      `<b class="badge ${r.status.cls}">${r.status.label}</b>`,
      r.leave && r.leave.better ? `Leave at ${hhmm(r.leave.at)} for safer roads` : r.why ? esc(r.why) : "",
    ]);
  } else rows.push(["tasks", "check-square", "No more tasks today", "", "Add one on the Tasks tab"]);
  const plans = Object.keys(S.hobbies)
    .filter((k) => S.hobbies[k])
    .map(hobbyPlan)
    .filter((p) => p.when === "today" || p.when === "any");
  const top = plans.filter((p) => p.when === "today").sort((a, b) => b.score - a.score)[0] || plans[0];
  if (top)
    rows.push([
      "hobby",
      "star",
      esc(cap(top.k)),
      `<b class="badge ${fitCls(top.score)}">${top.when === "any" ? "Any time" : hhmm(top.h)}</b>`,
      esc(top.label),
    ]);
  const rn = roadNow();
  rows.push(["road", "road", "Roads now", `<b class="badge ${rn.level}">${rn.level}</b>`, esc(rn.reasons[0] || "No problems expected")]);
  if (S.next.length) {
    const noon = S.next[12] || S.next[0];
    const n = S.tasks.filter((t) => taskDay(t) === 1).length;
    rows.push([
      "home",
      Icons.weatherName(noon.code, true),
      "Tomorrow",
      S.tom && S.tom.max != null ? `<b class="num">${S.tom.min}° / ${S.tom.max}°</b>` : "",
      `${Icons.describe(noon.code)}${n ? ` · ${n} task${n > 1 ? "s" : ""}` : ""}`,
    ]);
  }
  return card(
    "YOUR DAY",
    `<div class="glance">${rows
      .map(
        ([t, ic, title, right, sub]) =>
          `<button class="gl" data-t="${t}">${I(ic)}<span class="gt"><b>${title}</b>${sub ? `<small>${sub}</small>` : ""}</span>${right}</button>`,
      )
      .join("")}</div>`,
  );
}

/* ---------- Tasks ---------- */
function taskForm() {
  const e = S.editTask != null ? S.tasks[S.editTask] : null;
  const now = nowH();
  const t = e ? taskTime(e) : hhmm(Math.min(23, now + 1));
  const day = e ? taskDay(e) : 0;
  const mode = e ? e.mode : "bike";
  return card(
    e ? "EDIT TASK" : "ADD A TASK",
    `<div class="form">
     <input id="tn" placeholder="Task name, e.g. Bike to campus" value="${e ? attr(e.t) : ""}">
     <div class="g3">
      <input id="tt" type="time" value="${t}" aria-label="Time">
      <select id="tday" aria-label="Day"><option value="0"${day === 0 ? " selected" : ""}>Today</option><option value="1"${day === 1 ? " selected" : ""}>Tomorrow</option></select>
      <select id="tm" aria-label="Transport">${["bike", "walk", "car"].map((m) => `<option value="${m}"${m === mode ? " selected" : ""}>${cap(m)}</option>`).join("")}</select>
     </div>
     <div class="row">${e ? `<button class="ghost" id="tcancel">Cancel</button>` : ""}<button class="act" id="ta">${e ? "Save" : `${I("plus")}Add task`}</button></div>
    </div>`,
  );
}
function taskCard(t, i) {
  const r = taskScore(t);
  const sc = r.sc;
  return `<article class="task ${r.status.cls}">
   <div class="row sp"><span class="tname">${I(MODE_ICON[t.mode] || "check-square")}<b>${esc(t.t)}</b></span><span class="num tt">${taskDay(t) === 1 ? "Tomorrow " : ""}${taskTime(t)}</span></div>
   <div class="row sp"><b class="badge ${r.status.cls}">${r.status.label}</b><small class="num">${sc == null ? "" : `Score ${sc}/100`}</small></div>
   <div class="meter"><i style="width:${sc || 0}%"></i></div>
   <div class="thead">${esc(r.head)}</div>
   ${r.why ? `<small class="why">${esc(r.why)}</small>` : ""}
   ${r.tip ? `<small class="tip">${esc(r.tip)}</small>` : ""}
   ${r.leave && r.leave.better ? `<small class="leave">${I("clock")}Best time to leave: ${hhmm(r.leave.at)} (safer roads)</small>` : ""}
   <div class="acts"><button class="iconbtn" data-edit="${i}" aria-label="Edit">${I("edit")}</button><button class="iconbtn" data-del="${i}" aria-label="Remove">${I("trash")}</button></div>
  </article>`;
}
function tasks() {
  const idx = S.tasks.map((t, i) => [t, i]);
  const past = idx.filter(([t]) => taskPassed(t));
  const today = idx.filter(([t]) => !taskPassed(t) && taskDay(t) === 0);
  const later = idx.filter(([t]) => !taskPassed(t) && taskDay(t) >= 1);
  let html = taskForm();
  if (!today.length && !later.length) html += card("", `<p class="empty">No upcoming tasks. Add one above, or say “add a task” in the chat.</p>`);
  if (today.length) html += `<h2 class="sec">Today</h2>` + today.map(([t, i]) => taskCard(t, i)).join("");
  if (later.length) html += `<h2 class="sec">Tomorrow</h2>` + later.map(([t, i]) => taskCard(t, i)).join("");
  if (past.length)
    html += `<h2 class="sec">Earlier today</h2><div class="past">${past
      .map(
        ([t, i]) =>
          `<div class="row sp"><span>${I("check")}<span class="num">${taskTime(t)}</span> ${esc(t.t)}</span><button class="iconbtn" data-del="${i}" aria-label="Remove">${I("x")}</button></div>`,
      )
      .join("")}</div>`;
  return html;
}

/* ---------- Roads ---------- */
/* first hour from `from` whose estimated risk differs from the current one: “Icy from 17:00” */
function nextChange(from) {
  const cur = road(S.hours[from]);
  for (let h = from + 1; h <= 23; h++) if (road(S.hours[h]) !== cur) return { h, level: road(S.hours[h]), info: roadInfo(h) };
  return null;
}
function roads() {
  const now = nowH(),
    c = { Low: 0, Moderate: 0, High: 0 };
  const day = S.hours.filter((h) => h.h >= 6 && h.h <= 22);
  day.forEach((h) => c[road(h)]++);
  const rn = roadNow();
  const rd = S.rd;
  const st = rd && rd.station;
  const sel = S.rsel != null && S.hours[S.rsel] ? S.rsel : now;
  const info = sel === now ? rn : roadInfo(sel);
  const adv = roadAdvice(sel, info);
  const why = (i) => (i.reasons.length ? i.reasons.map(esc).join("<br>") : "No problems expected.");
  const chg = nextChange(now);
  // hero: a fresh real measurement if there is one, else the estimate
  const source = rn.measured
    ? `Measured ${st.ageMin} min ago at ${esc(rd.meta.station.name)} (${rd.meta.station.km} km)`
    : S.rdLoading
      ? "Estimated from the forecast · loading live road data…"
      : "Estimated from the forecast";
  let html = `<section class="hero road ${rn.level}"><small>Road risk now</small><div class="big">${rn.level}</div><small>${source}</small><p class="sub">${
    rn.reasons.length ? esc(rn.reasons[0]) : "No problems expected right now."
  }${chg ? ` · ${chg.level} from ${chg.h}:00` : ""}</p></section>`;
  if (st) {
    const grip = RoadAgent.gripLabel(st.friction);
    const cells = [
      st.state && ["Surface", st.state],
      st.road != null && ["Road temp", st.road + "°C"],
      st.air != null && ["Air temp", st.air + "°C"],
      grip && ["Grip", `${st.friction} (${grip})`],
      st.visKm != null && ["Visibility", st.visKm >= 1 ? Math.round(st.visKm) + " km" : Math.round(st.visKm * 1000) + " m"],
      st.warning && ["Warning", st.warning],
    ].filter(Boolean);
    html += card(
      `MEASURED AT THE ROAD · ${esc(rd.meta.station.name.toUpperCase())}`,
      `<div class="rgrid">${cells.map(([k, v]) => `<div><small>${k}</small><b>${esc(String(v))}</b></div>`).join("")}</div><small class="note">Road weather station ${rd.meta.station.km} km away, measured ${st.ageMin} min ago${
        st.ageMin > RoadAgent.STATION_FRESH_MIN ? " (too old to use for “now”)" : ""
      }.</small>`,
    );
  }
  html += card(
    "RISK BY HOUR · TAP AN HOUR",
    `<div class="hrs">${day
      .map(
        (h) =>
          `<button class="hr${h.h === sel ? " sel" : ""}" data-rh="${h.h}"><small>${hhmm(h.h)}</small><b class="badge ${road(h)}">${road(h)[0]}</b></button>`,
      )
      .join("")}</div><small class="note">L = Low, M = Moderate, H = High. ${c.High} high-risk hours today.</small>
   <div class="rwhy"><b>${sel}:00 · ${info.level}${sel === now && rn.measured ? " (measured)" : ""}</b><br><small>${why(info)}</small></div>`,
  );
  html += card(
    `WHAT TO DO AT ${sel}:00`,
    `<div class="radv"><div>${I("walk")}<span>${esc(adv.walk)}</span></div><div>${I("bike")}<span>${esc(adv.bike)}</span></div><div>${I("car")}<span>${esc(adv.car)}</span></div></div>`,
  );
  if (rd && rd.forecasts && rd.forecasts.length) {
    const f = rd.forecasts[0];
    html += card(
      `FINTRAFFIC ROAD FORECAST · ${esc(f.name.toUpperCase())}`,
      `<div class="rfc">${f.rows
        .map(
          (r) =>
            `<div><span>${r.label}${r.hour != null ? ` <small>(${r.hour}:00)</small>` : ""}</span><span class="pill ${r.level || "Moderate"}">${esc(r.condition)}</span><small>${
              r.roadTemp != null ? `road ${r.roadTemp}°C` : ""
            }${r.why ? ` · ${esc(r.why)}` : ""}</small></div>`,
        )
        .join("")}</div><small class="note">Official forecast for the main road ${f.km} km away.</small>`,
    );
  }
  const cam = rd && rd.meta && rd.meta.camera;
  if (cam) {
    const i = Math.min(S.camI, cam.presets.length - 1);
    const bucket = Math.floor(Date.now() / 600000); // the picture changes every 10 minutes
    html += card(
      `ROAD CAMERA · ${esc(cam.name.toUpperCase())}`,
      `<img class="rcam" alt="Road camera ${esc(cam.name)}" src="${RoadAgent.camImage(cam.presets[i])}?t=${bucket}">${
        cam.presets.length > 1 ? `<div class="chips">${cam.presets.map((_, k) => `<button data-cam="${k}"${k === i ? ' class="on"' : ""}>View ${k + 1}</button>`).join("")}</div>` : ""
      }<small class="note">${cam.km} km away · updated every 10 minutes.</small>`,
    );
  }
  html += `<small class="rsrc">${
    rd && rd.area
      ? "Road data: Fintraffic / digitraffic.fi (CC BY 4.0). Hours ahead are estimated from the Open-Meteo forecast, including the hours before (rain followed by frost)."
      : rd && rd.area === false
        ? "Live road data is only available in Finland; here the risk is estimated from the Open-Meteo forecast."
        : "Risk estimated from the Open-Meteo forecast."
  }</small>`;
  return html;
}

/* ---------- Hobbies ---------- */
function hobbyCard(k) {
  const p = hobbyPlan(k);
  const extra = [
    p.tips.length && `<small class="tip">${I("check")}Bring ${esc(p.tips.join(", "))}</small>`,
    p.nearby.length && `<small>${I("pin")}Nearby: ${esc(p.nearby.join(", "))}</small>`,
    p.gear.length && !p.tips.length && `<small>${I("info")}Gear: ${esc(p.gear.join(", "))}</small>`,
    S.hnote[k] && `<small class="muted">${esc(S.hnote[k])}</small>`,
  ].filter(Boolean);
  return `<article class="hcard">${ring(p.score)}<div class="hbody"><div class="row sp"><b>${esc(cap(k))}</b><button class="iconbtn" data-hb="${attr(k)}" aria-label="Pause ${attr(k)}" title="Pause">${I("pause")}</button></div><div class="slot ${p.when ? "" : "none"}">${esc(p.label)}</div><small class="why">${esc(p.why)}</small>${extra.join("")}</div></article>`;
}
function hobby() {
  const names = Object.keys(S.hobbies);
  const on = names.filter((k) => S.hobbies[k]);
  let html = card(
    "MY HOBBIES",
    `<div class="tg">${names
      .map(
        (k) =>
          `<span class="tgi${S.hobbies[k] ? " on" : ""}"><button data-hb="${attr(k)}" title="${S.hobbies[k] ? "Pause" : "Turn on"}">${esc(k)}</button><button class="tx" data-hdel="${attr(k)}" aria-label="Remove ${attr(k)}">${I("x")}</button></span>`,
      )
      .join("")}</div>
     <div class="composer small"><input id="hn" placeholder="Add a hobby, e.g. drawing"><button class="act" id="ha" aria-label="Add hobby">${I("plus")}</button></div>
     <small class="note">New hobbies are checked against your location and season in the chat. Tap a hobby to pause it.</small>`,
  );
  html += on.length ? on.map(hobbyCard).join("") : card("", `<p class="empty">Turn a hobby on above to see its best time.</p>`);
  if (S.future.length)
    html += card(
      "FUTURE INTERESTS",
      `<div class="list">${S.future
        .map(
          (f, i) =>
            `<div class="item"><div class="row sp"><b>${esc(f.name)}</b><span class="badge ${f.ready ? "Low" : "Moderate"}">${f.ready ? "Possible now" : "Not now"}</span></div><small>${esc(f.reason || "")}</small>${f.when ? `<small>${esc(f.when)}</small>` : ""}<div class="row sp"><small class="muted">Saved in ${esc(f.savedPlace || "")}</small><span class="links">${f.ready ? `<button data-fadd="${i}">Add</button>` : ""}<button data-frc="${i}">Re-check</button><button data-fdel="${i}">Remove</button></span></div></div>`,
        )
        .join("")}</div>`,
    );
  return html;
}

/* ---------- Chat ---------- */
function personaPicker() {
  const back = S.persona
    ? `<button class="pback" id="pcancel">Keep ${esc(persona().emoji + " " + persona().name)}</button>`
    : "";
  return card(
    "CHOOSE YOUR ASSISTANT",
    `<p class="ptitle">How should your assistant talk to you?</p><div class="personas">${PERSONAS.map(
      (p) =>
        `<button class="persona${p.id === S.persona ? " on" : ""}" data-persona="${p.id}"><span class="pe">${p.emoji}</span><span><b>${esc(p.name)}</b><small>${esc(p.blurb)}</small></span></button>`,
    ).join("")}</div><small class="pnote">You can change this any time from the chat.</small>${back}`,
  );
}
function bubble(m, av) {
  const text = esc(m.x).replace(/\n/g, "<br>");
  if (m.r === "u") return `<div class="m u">${text}</div>`;
  const dots = m.typing ? `<span class="dots" aria-label="typing"><i></i><i></i><i></i></span>` : "";
  return `<div class="mrow"><span class="av">${av}</span><div class="m a${m.typing ? " typing" : ""}">${dots}${text}</div></div>`;
}
function chat() {
  if (!S.persona || S.pickPersona) return personaPicker();
  const p = persona();
  const qs = S.quick.length ? S.quick : ["Can I bike to campus at 9?", "Best time to run today?", "How are the roads at 16?", "Review my tasks", "Add a task", "Add a hobby"];
  return `<section class="card chatcard"><div class="chead"><span class="av">${p.emoji}</span><span><b>${esc(p.name)}</b><small>Your assistant</small></span><button class="pchg" id="pchg">Change</button></div>
   <div class="chat" id="cl">${S.chat.map((m) => bubble(m, p.emoji)).join("")}</div></section>
   <div class="chips scroll">${qs.map((q) => `<button data-q="${attr(q)}">${esc(q)}</button>`).join("")}</div>
   <div class="composer"><input id="ci" placeholder="Ask about your plans" autocomplete="off"><button class="act" id="cs" aria-label="Send">${I("send")}</button></div>
   <details class="card settings"><summary>AI model</summary><div class="form"><input id="cm" value="${attr(S.model)}" placeholder="Model name"><small class="note">The key is kept on the server. Without the server, answers come from the built-in logic.</small></div></details>`;
}

/* ---------- loading and location ---------- */
function skeleton() {
  return `<div class="skel hero"></div><div class="card"><div class="sk w40"></div><div class="skrow">${'<div class="sk tile"></div>'.repeat(6)}</div></div><div class="card"><div class="sk w40"></div><div class="sk"></div><div class="sk w70"></div></div>`;
}
function picker() {
  return card(
    "CHOOSE A LOCATION",
    `<div class="form"><small>${esc(S.pmsg || "Which city do you want the weather for?")}</small><div class="composer small"><input id="pc" placeholder="City, e.g. Helsinki or Paris, France" value="${attr(S.pq)}"><button class="act" id="ps">Search</button></div>${S.places
      .map((p, i) => `<button class="place-opt" data-pl="${i}">${I("pin")}${esc([p.name, p.admin1, p.country].filter(Boolean).join(", "))}</button>`)
      .join("")}<button class="ghost" id="pl">Try my device location again</button></div>`,
  );
}

const V = { home, tasks, road: roads, hobby, chat };
function render() {
  const t = TABS.find((x) => x[0] === S.tab);
  $("#title").textContent = t[1];
  $("#src").textContent = S.src;
  $("#nav").innerHTML = TABS.map(
    (x) =>
      `<button data-t="${x[0]}" class="${x[0] == S.tab ? "on" : ""}"${x[0] == S.tab ? ' aria-current="page"' : ""}>${I(x[2])}<span>${x[1]}</span></button>`,
  ).join("");
  let html;
  if (S.needPlace) html = picker();
  else if (!S.hours.length) html = skeleton();
  else html = V[S.tab]();
  const toast = S.toast ? `<div class="toast" role="status"><span>${esc(S.toast.msg)}</span>${S.toast.undo ? `<button id="undo">Undo</button>` : ""}</div>` : "";
  $("#view").innerHTML = `<div class="page${S.anim ? " enter" : ""}">${html}</div>${toast}`;
  S.anim = false;
  const c = $("#cl");
  if (c) c.scrollTop = c.scrollHeight;
}
function showToast(msg, undo) {
  const t = { msg, undo };
  S.toast = t;
  setTimeout(() => {
    if (S.toast === t) {
      S.toast = null;
      render();
    }
  }, 6000);
}
function removeHobby(k) {
  delete S.hobbies[k];
  delete S.prof[k];
  delete S.hnote[k];
  delete S.hprofile[k];
  saveHobbies();
}
function saveTaskForm() {
  const n = $("#tn").value.trim();
  if (!n) return;
  const [h, m] = ($("#tt").value || "09:00").split(":").map(Number);
  const t = { t: n.slice(0, 40), h: h || 0, m: m || 0, mode: $("#tm").value, day: dayKey(+$("#tday").value === 1 ? 1 : 0) };
  if (S.editTask != null && S.tasks[S.editTask]) S.tasks[S.editTask] = t;
  else S.tasks.push(t);
  S.editTask = null;
  sortTasks();
  saveTasks();
  render();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.t) {
    if (S.tab !== d.t) S.anim = true;
    S.tab = d.t;
    if (d.t === "hobby") ensureHobbyCtx();
    render();
  } else if (d.h != null) {
    S.sel = +d.h;
    S.selDay = +d.d === 1 ? 1 : 0;
    render();
  } else if (d.del != null) {
    const i = +d.del;
    const gone = S.tasks.splice(i, 1)[0];
    if (S.editTask === i) S.editTask = null;
    saveTasks();
    if (gone) showToast(`Removed “${gone.t}”`, { task: gone });
    render();
  } else if (d.edit != null) {
    S.editTask = +d.edit;
    render();
    const n = $("#tn");
    if (n) n.focus();
  } else if (d.hb) {
    S.hobbies[d.hb] = !S.hobbies[d.hb];
    saveHobbies();
    render();
  } else if (d.hdel) {
    const k = d.hdel;
    const saved = { k, on: S.hobbies[k], prof: S.prof[k], note: S.hnote[k], profile: S.hprofile[k] };
    removeHobby(k);
    showToast(`Removed “${k}”`, { hobby: saved });
    render();
  } else if (d.rh) {
    S.rsel = +d.rh;
    render();
  } else if (d.cam) {
    S.camI = +d.cam;
    render();
  } else if (d.persona) choosePersona(d.persona);
  else if (b.id === "pchg") {
    S.pickPersona = true;
    render();
  } else if (b.id === "pcancel") {
    S.pickPersona = false;
    render();
  } else if (d.q) ask(d.q);
  else if (b.id === "ta") saveTaskForm();
  else if (b.id === "tcancel") {
    S.editTask = null;
    render();
  } else if (b.id === "undo") {
    const u = S.toast && S.toast.undo;
    S.toast = null;
    if (u && u.task) {
      S.tasks.push(u.task);
      sortTasks();
      saveTasks();
    } else if (u && u.hobby) {
      const h = u.hobby;
      S.hobbies[h.k] = h.on;
      if (h.prof) S.prof[h.k] = h.prof;
      if (h.note) S.hnote[h.k] = h.note;
      if (h.profile) S.hprofile[h.k] = h.profile;
      saveHobbies();
    }
    render();
  } else if (b.id === "ha") {
    const v = $("#hn").value.trim();
    if (v) {
      S.tab = "chat";
      S.anim = true;
      ask(`add ${v} as a hobby`);
    }
  } else if (b.id === "cs") {
    const v = $("#ci").value.trim();
    if (v) {
      const cm = $("#cm");
      S.model = (cm && cm.value.trim()) || S.model;
      ask(v);
    }
  } else if (d.fdel) {
    S.future.splice(+d.fdel, 1);
    saveFuture();
    render();
  } else if (d.fadd) futureToHobby(+d.fadd);
  else if (d.frc) recheckFuture(false);
  else if (d.pl) pickPlace(+d.pl);
  else if (b.id === "ps") searchPlace();
  else if (b.id === "chg") {
    S.pmsg = "";
    S.places = [];
    S.needPlace = true;
    render();
  } else if (b.id === "pl") {
    LOC.manual = false;
    init();
  } else if (b.id === "refresh") init();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const id = e.target.id;
  if (id === "ci") $("#cs").click();
  else if (id === "pc") searchPlace();
  else if (id === "hn") $("#ha").click();
  else if (id === "tn") $("#ta").click();
});
/* 24-hour clock at the forecast location */
const tick = () => {
  $("#clock").textContent = hhmm(nowH(), nowM());
};
tick();
setInterval(tick, 30000);
init();
