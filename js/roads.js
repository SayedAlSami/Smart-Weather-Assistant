/* Road Conditions Agent
 *
 * 1. estimate()      - road risk for any hour, from the forecast (works everywhere). Looks at the hour itself AND the
 *                      hours before it: rain followed by frost is the classic black-ice case.          [Open-Meteo]
 * 2. parseStation()  - what a real road weather station measures right now: road-surface temperature, surface
 *                      state (dry / wet / icy ...), grip (friction), visibility, warnings.   [Fintraffic Digitraffic]
 * 3. parseForecasts()- Fintraffic's own road-condition forecast for the nearest main roads (now, +2 h ... +12 h).
 * 4. advice()        - what to do about it, separately for walking, cycling and driving.
 * Digitraffic covers Finland only; elsewhere the app uses the estimate and says so.
 * Data: Fintraffic / digitraffic.fi, licence CC BY 4.0.
 *
 * Everything except loadRoad() is pure, so it can be tested without a browser or network.
 * Works in the browser (window.RoadAgent) and in Node (require).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RoadAgent = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const API = "https://tie.digitraffic.fi/api";
  const URLS = {
    stations: `${API}/weather/v1/stations`,
    stationData: (id) => `${API}/weather/v1/stations/${id}/data`,
    sections: `${API}/weather/v1/forecast-sections-simple`,
    forecasts: `${API}/weather/v1/forecast-sections-simple/forecasts`,
    cameras: `${API}/weathercam/v1/stations`,
  };
  const camImage = (presetId) => `https://weathercam.digitraffic.fi/${presetId}.jpg`;
  const FINLAND = { s: 59.3, n: 70.2, w: 19.0, e: 31.7 };
  const inFinland = (lat, lon) => lat >= FINLAND.s && lat <= FINLAND.n && lon >= FINLAND.w && lon <= FINLAND.e;
  const DAY = 864e5;
  const MAX_STATION_KM = 30, MAX_SECTION_KM = 15, MAX_CAMERA_KM = 15;
  const STATION_FRESH_MIN = 90; // older measurements are not used for "now"

  const r1 = (n) => Math.round(n * 10) / 10;
  const hh = (h) => `${h}:00`;
  function km(lat1, lon1, lat2, lon2) {
    const toR = (x) => (x * Math.PI) / 180;
    const a = Math.sin(toR(lat2 - lat1) / 2) ** 2 + Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * Math.sin(toR(lon2 - lon1) / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(a));
  }
  const level = (s) => (s >= 3 ? "High" : s >= 1 ? "Moderate" : "Low");
  const RANK = { Low: 0, Moderate: 1, High: 2 };
  const worse = (a, b) => (RANK[a] >= RANK[b] ? a : b);

  /* ---------- 1. estimate from the forecast ----------
     hour objects: { h, temp, precip, wind, code, dew?, soil?, vis?, snow? }  (soil = ground-surface temperature,
     a better stand-in for the road surface than air temperature; vis in m; snow in cm/h)
     prev = yesterday's hours, so 7:00 can look back at last night's rain. */
  const FREEZING_RAIN = [56, 57, 66, 67];
  const isSnow = (x) => (x.code >= 71 && x.code <= 77) || x.code === 85 || x.code === 86;
  function estimate(hours, prev, h) {
    const x = hours && hours[h];
    if (!x) return { level: "Low", score: 0, reasons: [] };
    const past = prev || [];
    const all = [...past, ...hours];
    const i = past.length + h;
    const surf = typeof x.soil === "number" ? x.soil : x.temp;
    const reasons = [];
    let s = 0;
    const add = (pts, text) => {
      s += pts;
      reasons.push(text);
    };
    if (FREEZING_RAIN.includes(x.code)) add(3, "Freezing rain: roads can turn to ice instantly");
    else if (isSnow(x) || x.snow > 0)
      add(surf <= 0 ? 3 : 2, `Snowfall${x.snow > 0 ? ` (${r1(x.snow)} cm/h)` : ""}: snowy, slippery roads`);
    else if (x.precip > 0 && surf <= 1)
      add(3, `${x.temp <= 0 ? "Sleet or rain" : "Rain"} on a near-freezing road (${r1(surf)}°C): ice can form`);
    if (!(x.precip > 0) && surf <= 0) {
      let wet = null, k = i - 1;
      for (; k >= Math.max(0, i - 6); k--)
        if (all[k] && all[k].precip > 0 && !isSnow(all[k]) && !FREEZING_RAIN.includes(all[k].code)) {
          wet = all[k];
          break;
        }
      if (wet) add(3, `Rain at ${hh(wet.h)}${k < past.length ? " yesterday" : ""}, now ${r1(surf)}°C: black ice likely`);
      else if (typeof x.dew === "number" && x.temp - x.dew <= 1.5) add(1, `Humid air on a freezing road (${r1(surf)}°C): frost likely`);
      else if (x.temp <= -1) add(1, `Below freezing (${x.temp}°C): icy patches possible`);
    }
    if (x.wind >= 12) add(1, isSnow(x) ? `Strong wind (${x.wind} m/s) with snow: drifting snow` : `Strong wind (${x.wind} m/s)`);
    if (typeof x.vis === "number" && x.vis < 1000)
      add(x.vis < 200 ? 2 : 1, `Fog: visibility about ${x.vis < 100 ? Math.round(x.vis) : Math.round(x.vis / 100) * 100} m`);
    return { level: level(s), score: s, reasons };
  }

  /* ---------- 2. a real road weather station (Digitraffic sensor names are Finnish) ---------- */
  function parseStation(j, now) {
    if (!j || !Array.isArray(j.sensorValues)) return null;
    const v = {};
    j.sensorValues.forEach((s) => (v[s.name] = s));
    const num = (k) => (v[k] && typeof v[k].value === "number" ? v[k].value : null);
    const txt = (k) => (v[k] && v[k].sensorValueDescriptionEn) || null;
    const time = (v.TIE_1 && v.TIE_1.measuredTime) || (v.ILMA && v.ILMA.measuredTime) || j.dataUpdatedTime || null;
    const st = {
      time,
      ageMin: time ? Math.round(((now || Date.now()) - Date.parse(time)) / 60000) : null,
      air: num("ILMA"), // air temperature
      road: num("TIE_1"), // road-surface temperature
      dew: num("KASTEPISTE"), // dew point
      state: txt("KELI_1"), // road surface state, e.g. "Wet and salty"
      warning: txt("VAROITUS_1"), // station warning, "OK" when none
      friction: num("KITKA1") != null ? num("KITKA1") : num("KITKA1_LUKU"), // grip, 0..1
      visKm: num("NÄKYVYYS_KM"),
      precip: txt("SADE"),
      ice: num("JÄÄN_MÄÄRÄ1"), // mm of ice on the road
      snow: num("LUMEN_MÄÄRÄ1"), // mm of snow on the road
    };
    return st.air == null && st.road == null && !st.state ? null : st;
  }
  function gripLabel(f) {
    return f == null ? null : f >= 0.6 ? "good" : f >= 0.45 ? "fair" : f >= 0.3 ? "slippery" : "very slippery";
  }
  function stationRisk(st) {
    const reasons = [];
    let s = 0;
    const up = (pts, text) => {
      s = Math.max(s, pts);
      reasons.push(text);
    };
    const state = (st.state || "").toLowerCase();
    if (/ice|icy|black/.test(state) || st.ice > 0) up(3, `Road surface: ${st.state || "ice"}`);
    else if (/snow|slush|frost|hoar/.test(state) || st.snow > 0) up(2, `Road surface: ${st.state || "snow"}`);
    else if (/wet|moist|damp/.test(state) && st.road != null && st.road <= 0.5) up(2, `Wet road at ${st.road}°C: it may freeze`);
    if (st.friction != null && st.friction < 0.3) up(3, `Very low grip (friction ${st.friction})`);
    else if (st.friction != null && st.friction < 0.45) up(2, `Reduced grip (friction ${st.friction})`);
    if (st.warning && !/^ok$/i.test(st.warning)) up(2, `Station warning: ${st.warning}`);
    if (st.visKm != null && st.visKm < 1) up(1, `Poor visibility (${Math.round(st.visKm * 1000)} m)`);
    return { level: s >= 3 ? "High" : s >= 1 ? "Moderate" : "Low", reasons };
  }

  /* ---------- 3. Fintraffic road-condition forecasts for road sections ---------- */
  const CONDITION = {
    NORMAL_CONDITION: { level: "Low", text: "Normal" },
    POOR_CONDITION: { level: "Moderate", text: "Poor" },
    EXTREMELY_POOR_CONDITION: { level: "High", text: "Very poor" },
  };
  const words = (s) => String(s).toLowerCase().replace(/_/g, " ");
  const ROAD_STATE = { PARTLY_ICY: "partly icy", ICE: "icy", WET_SNOW: "wet snow", MOIST: "moist" };
  function reasonText(r) {
    if (!r) return "";
    const out = [];
    for (const [k, v] of Object.entries(r)) {
      if (v === false || v == null) continue;
      if (k === "roadCondition") out.push(`road ${ROAD_STATE[v] || words(v)}`);
      else if (k === "freezingRainCondition") out.push("freezing rain");
      else if (k === "winterSlipperiness") out.push("winter slipperiness");
      else if (k === "windCondition") out.push(`${words(v)} wind`);
      else if (k === "precipitationCondition") out.push(words(v));
      else if (k === "visibilityCondition") out.push(`${words(v)} visibility`);
      else if (k === "frictionCondition") out.push(`${words(v)} grip`);
      else out.push(v === true ? words(k.replace(/Condition$/, "")) : words(v));
    }
    return out.join(", ");
  }
  /* local clock hour of an ISO time, given the forecast location's UTC offset in seconds */
  function localHour(iso, off) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return new Date(t + (off || 0) * 1000).getUTCHours();
  }
  function parseForecasts(j, sections, off) {
    if (!j || !Array.isArray(j.forecastSections)) return [];
    return sections
      .map((sec) => {
        const f = j.forecastSections.find((x) => x.id === sec.id);
        if (!f || !Array.isArray(f.forecasts)) return null;
        const rows = f.forecasts.map((x) => {
          const c = CONDITION[x.overallRoadCondition] || { level: null, text: words(x.overallRoadCondition || "unknown") };
          return {
            label: x.forecastName === "0h" ? "Now" : "+" + x.forecastName,
            hour: localHour(x.time, off),
            roadTemp: typeof x.roadTemperature === "number" ? x.roadTemperature : null,
            level: c.level,
            condition: c.text,
            why: reasonText(x.forecastConditionReason),
          };
        });
        return { ...sec, rows };
      })
      .filter(Boolean);
  }

  /* ---------- 4. what to do about it ---------- */
  function advice(lvl, reasons, o) {
    o = o || {};
    const why = (reasons || []).join(" ").toLowerCase();
    const icy = /ice|icy|frost|freez|black/.test(why);
    const snow = /snow|slush/.test(why);
    const fog = /fog|visibility/.test(why);
    const windy = /wind/.test(why);
    const walk =
      lvl === "Low" ? "Normal walking conditions."
      : icy ? "Icy pavements: wear shoes with good grip or ice grips, and take small steps."
      : snow ? "Snowy paths: wear boots with grip and allow a few extra minutes."
      : "Some slippery spots: watch your step.";
    let bike =
      lvl === "Low" ? "Fine for cycling."
      : lvl === "High" ? (icy || snow ? "Very slippery for bikes: only with studded tyres, otherwise take the bus or walk." : "Hard cycling conditions: consider the bus.")
      : icy || snow ? "Slippery bike paths: use studded tyres and ride slowly." : "Take care on the bike.";
    if (windy && lvl !== "Low") bike += " Strong wind will slow you down.";
    if (o.dark) bike += " Use front and rear lights.";
    let car =
      lvl === "Low" ? "Normal driving conditions."
      : lvl === "High" ? "Very slippery: braking distances can be several times longer. Leave 10–15 minutes earlier, or postpone the trip."
      : "Slippery in places: keep a longer gap to the car in front and brake early.";
    if (fog) car += " Fog: dipped headlights and lower speed.";
    if (o.winterTyres) car += " Winter tyres are required in Finland in December–February.";
    return { walk, bike, car };
  }

  /* ---------- loading (network, injected fetchJson, cached) ---------- */
  const nullStore = { get: () => null, set: () => {} };
  /* "Road 12, Lahti Laune" from "vt12_Lahti_Laune" */
  function prettyName(n) {
    const m = /^(vt|kt|st|mt|tie)?(\d+)_(.+)$/i.exec(n || "");
    return m ? `Road ${m[2]}, ${m[3].replace(/_/g, " ")}` : String(n || "").replace(/_/g, " ");
  }
  const point = (f) => (f && f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null);
  const live = (f) => f && f.properties && f.properties.collectionStatus === "GATHERING";
  function nearestStation(j, lat, lon) {
    const list = (j && j.features) || [];
    let best = null;
    for (const f of list) {
      const c = point(f);
      if (!live(f) || !c) continue;
      const d = km(lat, lon, c[1], c[0]);
      if (d <= MAX_STATION_KM && (!best || d < best.km)) best = { id: f.id, name: prettyName(f.properties.name), km: r1(d) };
    }
    return best;
  }
  function nearestSections(j, lat, lon) {
    const list = (j && j.features) || [];
    return list
      .map((f) => {
        const cs = f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : [];
        const d = cs.length ? Math.min(...cs.map((c) => km(lat, lon, c[1], c[0]))) : Infinity;
        return { id: f.id, name: (f.properties && f.properties.description) || f.id, km: r1(d) };
      })
      .filter((s) => s.km <= MAX_SECTION_KM)
      .sort((a, b) => a.km - b.km)
      .slice(0, 2);
  }
  function nearestCamera(j, lat, lon) {
    const list = (j && j.features) || [];
    let best = null;
    for (const f of list) {
      const c = point(f);
      const presets = ((f.properties && f.properties.presets) || []).filter((p) => p.inCollection !== false).map((p) => p.id);
      if (!live(f) || !c || !presets.length) continue;
      const d = km(lat, lon, c[1], c[0]);
      if (d <= MAX_CAMERA_KM && (!best || d < best.km)) best = { id: f.id, name: prettyName(f.properties.name), km: r1(d), presets };
    }
    return best;
  }
  /* Which station, road sections and camera are nearest: worked out once per place and kept for a week
     (the lists are large: ~200 KB of stations, ~450 KB of cameras). */
  async function loadMeta(lat, lon, fetchJson, store) {
    const key = `rd1:meta:${lat.toFixed(2)},${lon.toFixed(2)}`;
    const hit = store.get(key);
    if (hit && hit.t != null && Date.now() - hit.t < 7 * DAY) return hit.v;
    const get = (u) => fetchJson(u, 20000).catch(() => null);
    const [st, sec, cam] = await Promise.all([get(URLS.stations), get(URLS.sections), get(URLS.cameras)]);
    if (!st && !sec && !cam) return null;
    const meta = { station: nearestStation(st, lat, lon), sections: nearestSections(sec, lat, lon), camera: nearestCamera(cam, lat, lon) };
    if (st && sec && cam) store.set(key, { t: Date.now(), v: meta }); // only cache a complete answer
    return meta;
  }
  /* Live road data for a place. Never throws. { area:false } outside Finland; missing parts are null. */
  async function loadRoad(o) {
    const { lat, lon, fetchJson, off } = o;
    const store = o.store || nullStore;
    if (!inFinland(lat, lon)) return { area: false };
    const meta = await loadMeta(lat, lon, fetchJson, store);
    if (!meta) return { area: true, meta: null, station: null, forecasts: [] };
    const get = (u) => fetchJson(u, 15000).catch(() => null);
    const [stJ, fcJ] = await Promise.all([
      meta.station ? get(URLS.stationData(meta.station.id)) : null,
      meta.sections.length ? get(URLS.forecasts) : null,
    ]);
    return { area: true, meta, station: parseStation(stJ), forecasts: parseForecasts(fcJ, meta.sections, off) };
  }
  /* "now": a fresh real measurement beats the estimate */
  function nowRisk(est, station) {
    if (station && station.ageMin != null && station.ageMin <= STATION_FRESH_MIN) {
      const r = stationRisk(station);
      return { ...r, measured: true };
    }
    return { ...est, measured: false };
  }

  return {
    URLS, camImage, inFinland, km, STATION_FRESH_MIN,
    estimate, parseStation, stationRisk, gripLabel, parseForecasts, reasonText, localHour, advice,
    nearestStation, nearestSections, nearestCamera, prettyName, loadRoad, nowRisk, worse,
  };
});
