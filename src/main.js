import * as THREE from 'three';
import './style.css';
import { Track, computeRacingLine, applyWeather, WEATHERS, TRACKS, TRACK_IDS } from './sim/track.js';
import { Kart, KART_SPEC, collideKarts } from './sim/kart.js';
import { AIDriver } from './sim/ai.js';
import { RaceTracker, gridSlot } from './sim/race.js';
import { DriveAssist, DRIVE_MODES, PHYSICS_ASSISTS } from './sim/assist.js';
import { clamp, mulberry32 } from './sim/math.js';
import { buildTrackScene, buildSky } from './render/trackScene.js';
import { KartModel } from './render/kartModel.js';
import { CameraRig, CAMERA_MODES, noise1 } from './render/cameraRig.js';
import { PostFX } from './render/postfx.js';
import { Rain, WeatherLook } from './render/weather.js';
import { SkidMarks } from './render/skidmarks.js';
import { rubberTexture, nameTagTexture } from './render/textures.js';
import { KartAudio } from './audio.js';
import { Input } from './input.js';
import { Hud, fmtTime, escapeHtml } from './hud.js';
import { randomRoomCode, now, snapshotLimits, finishClaimPlausible, bestLapPlausible, NO_PROGRESS, shouldAutoRejoin, ROOM_REJOIN_GAP } from './netcheck.js';
import { GHOST_DT, GHOST_KEY, encodeGhost, sanitizeGhost } from './ghost.js';
import { sanitizeSettings, QUALITIES } from './settings.js';
import { applyOrientation, buttonTarget } from './orientation.js';
import { ResolutionGovernor, QualityTuner, QUALITY_STEPS } from './perf.js';
import { t, applyStatic, getLang, saveLang } from './i18n.js';
import { registerServiceWorker, setupInstallButton } from './pwa.js';

applyStatic();

const STEP = 1 / 240;
const RACE_LAPS = 3;
const COLORS = ['#2f6bff', '#e8322b', '#22b573', '#ff9f1a', '#9b5cff', '#f5d020', '#1fc8e0', '#ff4fa3'];
const BOT_NAMES = ['Mika', 'Jun', 'Rosa', 'Theo', 'Ari', 'Nils', 'Yuna'];
const SUITS = ['#1e4fd8', '#1d8a4b', '#e07b12', '#6d3fd1', '#2a2a2a', '#b0b0b0', '#c9202a'];
const params = new URLSearchParams(location.search);
const isTouch = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 1;

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  camera: 'helmet', motionBlur: 1, cameraShake: 1, lensDistortion: true, driveMode: 'easy', steerSens: 1, volume: 0.8,
  // Phones start low and let the tuner raise it; desktops start high.
  quality: isTouch ? 'low' : 'high', qualityAuto: isTouch, qualityCeiling: 'high', orientation: 'auto', weather: 'dry', track: 'lumen', name: '', color: COLORS[0], number: 12,
};
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('duskkart.settings') || '{}'); } catch { /* corrupt or blocked storage: use defaults */ }
  return sanitizeSettings(saved, DEFAULTS, { cameraModes: CAMERA_MODES, driveModes: DRIVE_MODES, colors: COLORS });
}
const settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem('duskkart.settings', JSON.stringify(settings)); } catch { /* storage unavailable: keep in memory */ }
}
const qualityParam = QUALITIES.includes(params.get('quality'));
if (qualityParam) settings.quality = params.get('quality');

// ---------------------------------------------------------------- renderer
const canvas = document.getElementById('view');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
} catch (err) {
  document.getElementById('boot').textContent = t('boot.nowebgl');
  throw err;
}
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = settings.quality !== 'low';
renderer.shadowMap.type = THREE.PCFShadowMap; // three r186 removed PCFSoftShadowMap
// The quality preset caps the pixel ratio; the governor scales below it while
// the frame rate is low.
const governor = new ResolutionGovernor();
// A ?quality= override is a test setup, not something to learn from.
const tuner = settings.qualityAuto && !qualityParam ? new QualityTuner(settings.quality, settings.qualityCeiling) : null;
const pixelRatio = () => Math.min(window.devicePixelRatio || 1, settings.quality === 'high' ? 1.5 : settings.quality === 'medium' ? 1.1 : 0.85) * governor.scale;

// Swapped as a whole by setTrack(); everything that reads them does so live.
let track = new Track(TRACKS[settings.track]);
let line = computeRacingLine(track);

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x5a6384, 0.0026);
const sunDir = new THREE.Vector3(-0.75, 0.2, -0.62).normalize();
const sky = buildSky(sunDir);
scene.add(sky);
const hemi = new THREE.HemisphereLight(0x8aa4dc, 0x3a2c26, 1.3);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffc49a, 1.15);
sun.castShadow = renderer.shadowMap.enabled;
sun.shadow.mapSize.setScalar(settings.quality === 'high' ? 2048 : 1024);
Object.assign(sun.shadow.camera, { left: -28, right: 28, top: 28, bottom: -28, near: 1, far: 160 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target);
let trackScene = buildTrackScene(track, line, { quality: settings.quality });
scene.add(trackScene.group);
const skid = new SkidMarks(rubberTexture());
scene.add(skid.mesh);
const rain = new Rain(settings.quality);
scene.add(rain.mesh);
const weatherLook = new WeatherLook({ scene, renderer, sky, hemi, sun, trackScene, rain });

const rig = new CameraRig(innerWidth / innerHeight);
rig.setMode(settings.camera);
rig.shakeScale = settings.cameraShake;
const post = new PostFX(renderer, scene, rig.camera, { bloom: settings.quality !== 'low' });
const audio = new KartAudio();
audio.volume = settings.volume;
const input = new Input(document.getElementById('touch'));
input.device = isTouch ? 'touch' : 'keyboard';
let driveAssist = new DriveAssist(track, line);
// One object for the page's lifetime: NetSession keeps a reference, and
// setTrack() refreshes its fields in place for the new course.
const netLimits = snapshotLimits(track);
const BOT_ASSISTS = { countersteer: true, brakeAssist: true };
const hud = new Hud(track, line);

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(w, h, false);
  post.setSize(w, h, pixelRatio());
  rig.camera.aspect = w / h;
  rig.camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// Mobile GPUs drop the WebGL context under memory pressure or when the tab is
// backgrounded. three.js rebuilds its GPU resources on restore; until then
// the canvas is black, so say so, stop the clock in local modes, and offer a
// reload if the browser never gives the context back.
const glLost = document.getElementById('gl-lost');
let glTimer = 0;
canvas.addEventListener('webglcontextlost', () => {
  G.glLost = true;
  if ((G.mode === 'race' || G.mode === 'trial') && !G.paused) pause(true);
  glLost.hidden = false;
  glLost.querySelector('button').hidden = true;
  clearTimeout(glTimer);
  glTimer = setTimeout(() => { glLost.querySelector('button').hidden = false; }, 4000);
});
canvas.addEventListener('webglcontextrestored', () => {
  G.glLost = false;
  clearTimeout(glTimer);
  glLost.hidden = true;
  resize();
});
glLost.querySelector('button').onclick = () => location.reload();

// ---------------------------------------------------------------- entities
const ghostMat = new THREE.MeshBasicMaterial({ color: 0x9fe0ff, transparent: true, opacity: 0.22, depthWrite: false });

class Entity {
  constructor({ id, name, color, number, suit, kind }) {
    this.id = id; this.name = name; this.color = color; this.number = number; this.kind = kind;
    this.model = new KartModel({ color, number, suit });
    this.model.setNight(G.weather === 'night');
    scene.add(this.model.root);
    this.model.root.traverse((o) => { if (o.isMesh) o.castShadow = true; });
    if (kind === 'remote' || kind === 'ghost') {
      this.kart = { x: 0, z: 0, heading: 0, vx: 0, vz: 0, omega: 0, steer: 0, rpm: 1900, throttle: 0, s: 0, lateral: 0, spec: KART_SPEC, rumble: 0, impact: 0, ax: 0, ay: 0, get speed() { return Math.hypot(this.vx, this.vz); } };
      this.spin = [0, 0, 0, 0];
    } else {
      this.kart = new Kart();
    }
    if (kind === 'ghost') this.model.root.traverse((o) => { if (o.isMesh) { o.material = ghostMat; o.castShadow = false; } });
    if (kind !== 'player' && kind !== 'ghost') {
      const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: nameTagTexture(name, color), transparent: true, depthWrite: false }));
      tag.scale.set(1.3, 0.33, 1);
      tag.position.y = 1.45;
      this.model.root.add(tag);
      this.tag = tag;
    }
    this.hidden = false;
    this.spectator = false;
  }

  /** Drivers outside the current race grid are drawn as see-through ghosts. */
  setSpectator(on) {
    this.spectator = on;
    this.model.root.traverse((o) => {
      if (!o.isMesh) return;
      if (on) {
        o.userData.solidMat ??= o.material;
        o.material = ghostMat;
        o.castShadow = false;
      } else if (o.userData.solidMat) {
        o.material = o.userData.solidMat;
        o.castShadow = true;
      }
    });
    if (this.tag) {
      this.tag.material.map.dispose();
      this.tag.material.map = nameTagTexture(on ? t('tag.spectator', { name: this.name }) : this.name, this.color);
      this.tag.material.opacity = on ? 0.6 : 1;
    }
  }

  pose(alpha, time) {
    const k = this.kart;
    if (this.kind === 'remote' || this.kind === 'ghost') {
      const sp = k.speed;
      for (let i = 0; i < 4; i++) this.spin[i] += (sp / (i < 2 ? 0.13 : 0.14)) * (1 / 60);
      const ay = -sp * k.omega;
      return { x: k.x, z: k.z, heading: k.heading, steer: k.steer, wheelSpin: this.spin, roll: clamp(ay * 0.0045, -0.06, 0.06), pitch: 0, lift: 0, liftSide: 1 };
    }
    const p = k.prev;
    let dh = k.heading - p.heading;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    const att = k.attitude();
    return {
      x: p.x + (k.x - p.x) * alpha,
      z: p.z + (k.z - p.z) * alpha,
      heading: p.heading + dh * alpha,
      steer: k.steer,
      wheelSpin: k.wheels.map((w) => w.spin),
      roll: att.roll, pitch: att.pitch, lift: att.lift, liftSide: att.liftSide,
      // Curb buzz only while rolling over it (smooth noise: a 14 Hz sine aliased at 60 fps).
      bump: k.rumble ? noise1(time * 12) * 0.004 * k.rumble * clamp(k.speed / 8, 0, 1) : 0,
    };
  }

  dispose() {
    scene.remove(this.model.root);
    this.model.dispose();
  }
}

// ---------------------------------------------------------------- game state
const G = {
  mode: 'attract', // attract | race | trial | online
  phase: 'idle', // grid | go | done | free
  entities: [],
  player: null,
  ghost: null,
  tracker: null,
  simTime: 0,
  acc: 0,
  paused: false,
  goTime: Infinity,
  lightsStart: Infinity,
  lightsShown: -1,
  follow: null,
  attractTimer: 0,
  finishAt: null,
  resultsShown: false,
  lastReset: -10,
  ghostRec: [],
  ghostBest: null,
  ghostBestTime: null, // lap time of ghostBest (s)
  net: null,
  raceId: null,
  grid: [],
  remoteFin: new Map(),
  remoteBest: new Map(), // best laps that came with confirmed finishes
  pendingFin: new Map(), // finish claims waiting for the peer's progress to confirm them
  goWall: null, // online: start signal on our wall clock (ms); race time follows it
  sendTimer: 0,
  wrongShown: 0,
  glLost: false,
  weather: 'dry', // weather of the session being driven (online: the host's pick)
  ghostFor: null, // "course/weather" G.ghostBest was driven in
};

/**
 * Input: weather id (untrusted for online — unknown ids become dry).
 * Output: none; sets G.weather.
 * Why one entry point: grip (track + AI speed profile), visuals and sound
 * must switch together, or bots would brake for rain on a dry-looking track.
 */
function setWeather(id) {
  G.weather = applyWeather(track, line, id);
  weatherLook.apply(G.weather);
  audio.setWet(G.weather === 'rain');
  // Night is the one look that also touches the karts: headlight beams on.
  const night = G.weather === 'night';
  for (const e of G.entities) e.model?.setNight?.(night);
  if (G.ghost?.model) G.ghost.model.setNight(night);
}
setWeather(settings.weather);

/** Frees the GPU buffers and textures of a scene subtree that is being dropped. */
function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [o.material].flat()) {
      if (!m) continue;
      for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
      m.dispose();
    }
  });
}

/**
 * Input: course id (untrusted for online — unknown ids become the club layout).
 * Output: true when the course actually changed.
 * Why swap at runtime instead of reloading the page (as the quality setting
 * does): online, the host picks the course and a reload would drop the P2P
 * session. Callers re-place their karts afterwards; bots' drivers are
 * pointed at the new line here so an autopilot never steers for the old one.
 */
function setTrack(id) {
  if (!TRACKS[id]) id = 'lumen';
  if (track.id === id) return false;
  track = new Track(TRACKS[id]);
  line = computeRacingLine(track);
  scene.remove(trackScene.group);
  disposeTree(trackScene.group);
  trackScene = buildTrackScene(track, line, { quality: settings.quality });
  scene.add(trackScene.group);
  weatherLook.setTrackScene(trackScene);
  driveAssist = new DriveAssist(track, line);
  hud.setTrack(track, line);
  Object.assign(netLimits, snapshotLimits(track));
  for (const e of G.entities) {
    if (e.ai) { e.ai.track = track; e.ai.line = line; e.ai.passDir?.clear(); }
  }
  skid.clear();
  // Grip and the AI speed profile belong to the line just built.
  setWeather(G.weather);
  return true;
}


function clearEntities() {
  for (const e of G.entities) e.dispose();
  G.entities = [];
  G.player = null;
  if (G.ghost) { G.ghost.dispose(); G.ghost = null; }
  skid.clear();
  audio.stopOthers();
}

function place(e, slot) {
  const g = gridSlot(track, slot);
  e.kart.reset(g.x, g.z, g.heading);
  if (e.kart.step) e.kart.step({ brake: 1, hold: true }, STEP, track);
  if (e.kart.savePrev) e.kart.savePrev();
}

function addBots(count, startSlot, rand) {
  for (let i = 0; i < count; i++) {
    const e = new Entity({
      id: `bot${i}`, name: BOT_NAMES[i % BOT_NAMES.length], color: COLORS[(i + 1) % COLORS.length],
      number: [7, 21, 33, 44, 5, 88, 16][i % 7], suit: SUITS[i % SUITS.length], kind: 'bot',
    });
    e.ai = new AIDriver(track, line, { pace: 0.9 + rand() * 0.075, seed: 100 + i, lineBias: (rand() - 0.5) * 0.8 });
    place(e, startSlot + i);
    G.entities.push(e);
  }
}

function addPlayer(slot) {
  const e = new Entity({ id: 'me', name: settings.name || 'You', color: settings.color, number: settings.number, suit: '#c9202a', kind: 'player' });
  place(e, slot);
  G.entities.push(e);
  G.player = e;
  G.follow = e;
  if (params.get('autopilot')) e.ai = new AIDriver(track, line, { pace: 0.95, seed: 9 });
  return e;
}

function startCountdown(goTime, goWall = null) {
  G.phase = 'grid';
  G.goTime = goTime;
  G.goWall = goWall;
  G.lightsStart = goTime - 5.4 - (G.mode === 'online' ? 0 : Math.random() * 0.8);
  G.lightsShown = -1;
  G.finishAt = null;
  G.resultsShown = false;
  G.finalShown = false;
  // Control hints stay up through the lights and fade a few seconds after GO.
  hud.showKeys(true);
}

function startLocal(mode) {
  closeOnline();
  clearEntities();
  G.mode = mode;
  G.paused = false;
  setTrack(settings.track);
  setWeather(settings.weather);
  const rand = mulberry32((Math.random() * 1e9) | 0);
  if (mode === 'race') {
    addBots(5, 0, rand);
    const bots = G.entities.slice();
    // Player starts 4th on the grid.
    addPlayer(3);
    bots.forEach((b, i) => place(b, i < 3 ? i : i + 1));
    G.tracker = new RaceTracker(track, RACE_LAPS);
  } else {
    addPlayer(0);
    G.tracker = new RaceTracker(track, 0);
    G.ghostRec = [];
    G.ghost = null;
    // Each course and weather keeps its own record: a dry ghost is
    // unbeatable in the rain, and one from another course is meaningless.
    const ghostFor = `${track.id}/${G.weather}`;
    if (G.ghostFor !== ghostFor) { G.ghostBest = null; G.ghostBestTime = null; G.ghostFor = ghostFor; }
    // Storage wins when it has a record; otherwise keep this visit's (blocked storage).
    const saved = loadTrialRecord();
    if (saved) { G.ghostBest = saved.rec; G.ghostBestTime = saved.time; }
  }
  for (const e of G.entities) G.tracker.add(e.id, e.kart.s, 0);
  rig.setMode(settings.camera);
  startCountdown(G.simTime + (mode === 'trial' ? 5.5 : 6.4));
  if (mode === 'trial') G.lightsStart = G.goTime - 5.2;
  enterDriving();
  hud.info(t('info.course', { track: t(`track.${track.id}`), weather: t(`weather.${G.weather}`) }), 2500);
}

function startAttract() {
  closeOnline();
  clearEntities();
  G.mode = 'attract';
  G.phase = 'go';
  setTrack(settings.track);
  setWeather(settings.weather);
  G.goTime = G.simTime;
  const rand = mulberry32(42);
  addBots(6, 0, rand);
  G.tracker = null;
  // Spread the field around the lap so the camera always has company.
  G.entities.forEach((e, i) => {
    const f = track.frameAt(80 + i * 11);
    e.kart.reset(f.x + f.nx * (i % 2 ? 1.5 : -1.5), f.z + f.nz * (i % 2 ? 1.5 : -1.5), Math.atan2(f.tx, f.tz));
    e.kart.vx = f.tx * 12; e.kart.vz = f.tz * 12;
  });
  G.follow = G.entities[2];
  G.attractTimer = 0;
  rig.setMode('helmet');
  hud.show(false);
  hud.showKeys(false);
  trackScene.setStartLights(0, false);
}

// ---------------------------------------------------------------- simulation
function playerInput() {
  const e = G.player;
  if (!e) return { steer: 0, throttle: 0, brake: 0 };
  if (e.ai && (e.autopilot || params.get('autopilot'))) return e.ai.update(e.kart, G.entities.map((x) => x.kart), STEP);
  if (G.paused || uiBlocksDriving()) return { steer: 0, throttle: 0, brake: 0.4 };
  const others = G.entities.filter((x) => x !== e && !x.hidden && !x.noCollide).map((x) => x.kart);
  // Steering sensitivity scales the raw input, before the driving assist blends
  // its own guidance in: a lower setting calms the keyboard without losing the
  // easy-mode line help.
  return driveAssist.apply(e.kart, { steer: input.steer * settings.steerSens, throttle: input.throttle, brake: input.brake }, settings.driveMode, others, STEP);
}

function playerDriving(e) {
  return e.kind === 'player' && !(e.ai && (e.autopilot || params.get('autopilot')));
}

function resetKart(e) {
  const k = e.kart;
  const f = track.frameAt(k.s);
  const lat = clamp(k.lateral, -2.5, 2.5);
  k.reset(f.x + f.nx * lat, f.z + f.nz * lat, Math.atan2(f.tx, f.tz));
  k.step({ brake: 1, hold: true }, STEP, track);
  k.savePrev();
}

function simStep(h) {
  G.simTime += h;
  const t = G.simTime;
  const canDrive = G.phase === 'go' || G.phase === 'free' || G.phase === 'done';
  const others = G.entities.map((e) => e.kart);
  for (const e of G.entities) {
    if (e.kind === 'remote') continue;
    let inp;
    if (e.kind === 'player') inp = playerInput();
    else inp = e.ai.update(e.kart, others, h);
    if (inp.reset) resetKart(e);
    if (!canDrive) inp = { steer: 0, throttle: e.kind === 'player' ? inp.throttle * 0.6 : 0, brake: 1, hold: true };
    e.kart.savePrev();
    e.kart.step(inp, h, track, playerDriving(e) ? PHYSICS_ASSISTS[settings.driveMode] : BOT_ASSISTS);
  }
  // Contacts.
  const ents = G.entities;
  for (let i = 0; i < ents.length; i++) {
    const a = ents[i];
    if (a.hidden) continue;
    for (let j = i + 1; j < ents.length; j++) {
      const b = ents[j];
      if (b.hidden || b.noCollide || a.noCollide) continue;
      if (a.kind === 'remote' && b.kind === 'remote') continue;
      if (a.kind === 'remote') collideKarts(b.kart, a.kart, false);
      else collideKarts(a.kart, b.kart, b.kind !== 'remote');
    }
  }
  if (G.tracker && G.phase !== 'grid') {
    const rt = t - G.goTime;
    for (const e of ents) {
      if (e.kind === 'remote' || !G.tracker.entries.has(e.id)) continue;
      const ev = G.tracker.update(e.id, e.kart.s, rt, h);
      if (ev) onRaceEvent(e, ev, rt);
    }
  }
  if (G.mode === 'trial' && G.phase === 'go' && G.player) {
    G.ghostTick = (G.ghostTick || 0) + h;
    // Subtract instead of zeroing, with a float epsilon: 12 steps of 1/240 s
    // sum to just under 0.05, and zeroing sampled every 13th step — the
    // ghost then replayed ~8% faster than it was driven.
    if (G.ghostTick >= GHOST_DT - 1e-9) {
      G.ghostTick -= GHOST_DT;
      const k = G.player.kart;
      G.ghostRec.push([k.x, k.z, k.heading, k.steer]);
    }
  }
}

function onRaceEvent(e, ev, rt) {
  const entry = G.tracker.entries.get(e.id);
  if (e.kind !== 'player') return;
  if (ev === 'start') {
    if (G.mode === 'trial') {
      G.ghostRec = [];
      G.ghostTick = GHOST_DT - STEP; // sample on this crossing step: replay starts here
      // A record from an earlier visit races from the first crossing.
      if (G.ghostBest) spawnGhost();
    }
    return;
  }
  if (ev === 'lap') {
    const lt = entry.lastLap;
    if (G.mode === 'trial') {
      // Compare against the saved record (= the ghost on track), not just this session.
      const ref = G.ghostBestTime;
      const improved = ref === null || lt < ref;
      const delta = ref !== null ? ` (${lt - ref >= 0 ? '+' : ''}${(lt - ref).toFixed(3)})` : '';
      hud.flash(`${fmtTime(lt)}${delta}`, 2200, improved ? 'good' : 'warn');
      if (improved) {
        G.ghostBest = G.ghostRec;
        G.ghostBestTime = lt;
        saveTrialRecord(lt, G.ghostRec);
        spawnGhost();
      }
      G.ghostRec = [];
      G.ghostTick = GHOST_DT - STEP;
      G.ghostT0 = G.simTime;
      return;
    }
    const laps = G.tracker.laps;
    hud.flash(entry.lap === laps ? t('race.finalLap') : t('race.lap', { a: entry.lap, b: laps }), 1500, entry.lap === laps ? 'gold' : '');
  }
  if (ev === 'finish') {
    const pos = positionOfMe();
    hud.flash(t('race.finish', { p: pos }), 3500, 'gold');
    audio.beep(880, 0.4, 0.2);
    e.autopilot = true;
    if (!e.ai) e.ai = new AIDriver(track, line, { pace: 0.8, seed: 5 });
    G.finishAt = G.simTime;
    if (G.mode === 'online' && G.net) G.net.sendFinish({ raceId: G.raceId, time: rt, best: entry.bestLap });
  }
}

/**
 * Input: course id and weather (default: what is being driven now).
 * Output: localStorage key for that trial record.
 * Why the club course in the dry keeps the bare key: records saved before
 * courses and weather existed were all that, so they stay valid without a
 * migration.
 */
function trialKey(trackId = track.id, weather = G.weather) {
  return GHOST_KEY + (trackId === 'lumen' ? '' : `.${trackId}`) + (weather === 'dry' ? '' : `.${weather}`);
}

const courseLengths = {};
/**
 * Input: course id and weather. Output: saved best lap (s) or null.
 * Why it validates like loadTrialRecord: the menu must not show a time the
 * trial itself would reject (other layout, forged blob). Course lengths are
 * built once — a Track is cheap but the menu asks on every click.
 */
function savedBest(trackId, weather) {
  courseLengths[trackId] ??= new Track(TRACKS[trackId]).length;
  try { return sanitizeGhost(JSON.parse(localStorage.getItem(trialKey(trackId, weather)) || 'null'), courseLengths[trackId])?.time ?? null; } catch { return null; }
}

/**
 * Input: none (reads localStorage). Output: { time, rec } or null.
 * Why null on any failure: blocked storage or a stale/corrupt blob must
 * never stop a time trial from starting — it just runs without a ghost.
 */
function loadTrialRecord() {
  try { return sanitizeGhost(JSON.parse(localStorage.getItem(trialKey()) || 'null'), track.length); } catch { return null; }
}

function saveTrialRecord(time, rec) {
  try { localStorage.setItem(trialKey(), JSON.stringify(encodeGhost({ time, rec, trackLength: track.length }))); } catch { /* storage full or blocked: the record lives for this visit only */ }
}

function spawnGhost() {
  if (!G.ghost) {
    G.ghost = new Entity({ id: 'ghost', name: 'ghost', color: '#9fe0ff', number: 0, kind: 'ghost' });
  }
  G.ghostT0 = G.simTime;
}

function updateGhost() {
  const g = G.ghost;
  if (!g || !G.ghostBest || G.ghostBest.length < 2) return;
  const f = (G.simTime - G.ghostT0) / GHOST_DT;
  const i = Math.floor(f);
  if (i >= G.ghostBest.length - 1) { g.model.root.visible = false; return; }
  g.model.root.visible = true;
  const a = G.ghostBest[i], b = G.ghostBest[i + 1], k = f - i;
  let dh = b[2] - a[2];
  dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  const K = g.kart;
  K.vx = (b[0] - a[0]) / GHOST_DT; K.vz = (b[1] - a[1]) / GHOST_DT;
  K.x = a[0] + (b[0] - a[0]) * k; K.z = a[1] + (b[1] - a[1]) * k;
  K.heading = a[2] + dh * k; K.steer = a[3];
  K.omega = dh / GHOST_DT;
}

// ---------------------------------------------------------------- standings
function raceRows() {
  const rows = [];
  if (G.mode === 'online') {
    for (const id of G.grid) {
      if (id === G.net.selfId && G.player) {
        const en = G.tracker.entries.get('me');
        rows.push({ id, name: G.player.name, color: G.player.color, me: true, progress: en.progress, finished: en.finished, time: en.finishTime, best: en.bestLap });
      } else {
        const e = G.entities.find((x) => x.id === id);
        if (!e) continue;
        const fin = G.remoteFin.get(id);
        rows.push({ id, name: e.name, color: e.color, progress: e.kart.progress ?? -1e9, finished: fin !== undefined, time: fin, best: G.remoteBest.get(id) ?? null });
      }
    }
  } else if (G.tracker) {
    for (const en of G.tracker.entries.values()) {
      const e = G.entities.find((x) => x.id === en.id);
      rows.push({ id: en.id, name: e.name, color: e.color, me: e.kind === 'player', progress: en.progress, finished: en.finished, time: en.finishTime, best: en.bestLap });
    }
  }
  rows.sort((a, b) => {
    if (a.finished && b.finished) return a.time - b.time;
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    return b.progress - a.progress;
  });
  return rows;
}

function positionOfMe() {
  return raceRows().findIndex((r) => r.me) + 1;
}

function showResults() {
  G.resultsShown = true;
  const rows = raceRows();
  const leader = rows.find((r) => r.finished);
  const tbl = document.getElementById('res-table');
  tbl.innerHTML = `<tr><th>#</th><th>${t('res.driver')}</th><th class="t">${t('res.time')}</th><th class="t">${t('res.best')}</th></tr>` + rows.map((r, i) => {
    const time = r.finished ? (i === 0 || !leader ? fmtTime(r.time) : `+${(r.time - leader.time).toFixed(3)}`) : t('res.running');
    return `<tr class="${r.me ? 'me' : ''}"><td>${i + 1}</td><td>${escapeHtml(r.name)}</td><td class="t">${time}</td><td class="t">${fmtTime(r.best)}</td></tr>`;
  }).join('');
  const me = rows.findIndex((r) => r.me) + 1;
  document.getElementById('res-title').textContent = me ? t('res.titlePos', { p: me }) : t('res.title');
  document.getElementById('btn-again').textContent = t(G.mode === 'online' ? 'res.toLobby' : 'res.again');
  document.getElementById('btn-again').disabled = false;
  ui.show('results');
}

// ---------------------------------------------------------------- online
let joinSeq = 0; // bumps whenever a pending join must be abandoned

function closeOnline() {
  joinSeq++;
  if (G.net) { G.net.leave(); G.net = null; G.netLeftAt = now(); }
  hud.netStatus('');
  G.remoteFin.clear();
  G.remoteBest.clear();
  G.pendingFin.clear();
  G.grid = [];
  G.goWall = null;
}

function profile() {
  return { name: settings.name || 'Driver', color: settings.color, number: settings.number, track: settings.track };
}

/**
 * Input: room code; rejoin = true when re-entering the room we are in.
 * Output: promise, resolves once the session is up (or the join was abandoned).
 * Why rejoin is allowed from the lobby and free roam: a fresh entry is only
 * valid from the online form, but "다시 연결" starts in the lobby and the
 * automatic retry also fires while free-roaming alone.
 */
async function joinOnline(code, { rejoin = false } = {}) {
  // The WebRTC stack is a separate chunk, fetched only when going online.
  const seq = ++joinSeq;
  // A different room (or a fresh entry) gets its own automatic retries.
  if (!rejoin) G.rejoins = 0;
  const btn = document.getElementById('btn-join');
  const errBox = document.getElementById('online-error');
  errBox.hidden = true;
  btn.disabled = true;
  btn.textContent = t('online.loading');
  let NetSession;
  try {
    ({ NetSession } = await import('./net.js'));
  } catch (err) {
    console.error(err);
    // The HUD is hidden behind the menus, so report it on the form itself.
    errBox.textContent = t('online.loadFailed');
    errBox.hidden = false;
    return;
  } finally {
    btn.disabled = false;
    btn.textContent = t('online.join');
  }
  // Abandoned while loading: another mode started, or the player left the
  // form. A re-entry starts in the lobby panel or in free roam behind it.
  const from = ui.current;
  if (seq !== joinSeq || (rejoin ? from !== 'lobby' && from !== null : from !== 'online')) return;
  // Re-entered while free-roaming: keep driving instead of raising the lobby.
  const keepDriving = rejoin && from === null;
  // Leave first, then give trystero ROOM_REJOIN_GAP to drop the old room's
  // relay topics; joining in the same tick lost the new subscriptions.
  if (G.net) { G.net.leave(); G.net = null; G.netLeftAt = now(); }
  const settle = ROOM_REJOIN_GAP - (now() - (G.netLeftAt ?? -Infinity));
  if (settle > 0) {
    await new Promise((resolve) => setTimeout(resolve, settle));
    if (seq !== joinSeq) return;
  }
  closeOnline();
  clearEntities();
  G.mode = 'online';
  G.phase = 'free';
  G.tracker = null;
  G.raceId = null;
  G.paused = false;
  const net = new NetSession(code, profile(), netLimits, {
    onProfile: () => refreshLobby(),
    onPeerJoin: (id) => {
      refreshLobby();
      // Tell latecomers a race is already running (they wait in the lobby).
      if (G.net?.isHost && G.raceId && G.phase !== 'free') G.net.aRace.send({ type: 'busy', raceId: G.raceId }, { target: id });
    },
    onPeerLeave: (id, wasHost) => {
      const e = G.entities.find((x) => x.id === id);
      if (e) { e.dispose(); G.entities.splice(G.entities.indexOf(e), 1); }
      G.pendingFin.delete(id);
      if (wasHost && G.net) hud.info(t(G.net.isHost ? 'info.hostLeftMe' : 'info.hostLeft'), 3500);
      else hud.info(t('info.driverLeft'));
      if (!abandonEmptyRace()) refreshLobby();
    },
    onRace: (m, from) => handleRaceMsg(m, from),
    onFinish: (m, from) => onRemoteFinish(m, from),
    onError: (msg) => hud.info(msg, 4000),
  });
  G.net = net;
  // Alone, we are the host: our own course until a host's profile says otherwise.
  setTrack(settings.track);
  addPlayer(Math.floor(Math.random() * 6));
  rig.setMode(settings.camera);
  document.getElementById('lobby-code').textContent = code;
  G.diagOpened = false;
  document.getElementById('net-diag').open = false;
  // Same room code after a re-entry: a link shown for manual copying still holds.
  if (!rejoin) document.getElementById('invite-box').hidden = true;
  renderNetDiag();
  history.replaceState(null, '', `#room=${code}`);
  refreshLobby();
  if (!keepDriving) ui.show('lobby');
  hud.show(true);
  hud.setLights(0, false, false);
  trackScene.setStartLights(0, false);
}

function handleRaceMsg(m, from) {
  if (!G.net || !m || typeof m !== 'object') return;
  // Only the current host may direct races.
  if (from !== G.net.hostId && from !== G.net.selfId) return;
  if (m.type === 'start' && Array.isArray(m.grid)) {
    const startAt = Number(m.startAt);
    if (!Number.isFinite(startAt)) return;
    G.raceId = String(m.raceId);
    G.grid = m.grid.filter((x) => typeof x === 'string').slice(0, 8);
    G.remoteFin.clear();
    G.remoteBest.clear();
    G.pendingFin.clear();
    const mySlot = G.grid.indexOf(G.net.selfId);
    // Untrusted: a missing or unknown value means the club layout in the dry.
    setTrack(TRACK_IDS.includes(m.track) ? m.track : 'lumen');
    setWeather(WEATHERS.includes(m.weather) ? m.weather : 'dry');
    G.tracker = new RaceTracker(track, clamp(Number(m.laps) || RACE_LAPS, 1, 10));
    if (mySlot >= 0 && G.player) {
      place(G.player, mySlot);
      G.player.autopilot = false;
      G.tracker.add('me', G.player.kart.s, 0);
    }
    const startWall = from === G.net.selfId ? startAt : G.net.toLocal(startAt, from);
    startCountdown(G.simTime + (startWall - now()) / 1000, startWall);
    skid.clear();
    enterDriving();
    const wx = t('info.wx', { track: t(`track.${track.id}`), weather: G.weather === 'dry' ? '' : ` · ${t(`weather.${G.weather}`)}` });
    hud.info(mySlot >= 0 ? t('info.grid', { n: mySlot + 1, wx }) : t('info.spectate', { wx }), 2500);
  } else if (m.type === 'lobby') {
    backToLobby();
  } else if (m.type === 'busy') {
    hud.info(t('info.raceRunning'), 3500);
  }
}

/**
 * True while another peer is still driving a race we are not part of — e.g.
 * we took over as host after the old host left, having joined too late to
 * race. Starting now would pull them out of it, so the host has to confirm.
 */
function raceRunningElsewhere() {
  const net = G.net;
  if (!net || (G.phase !== 'free' && G.grid.includes(net.selfId))) return false;
  for (const p of net.peers.values()) {
    const s = p.snaps[p.snaps.length - 1];
    if (s && (s[11] & 1) && !(s[11] & 2) && !net.stale(p.id)) return true;
  }
  return false;
}

function hostStart() {
  const net = G.net;
  if (!net || !net.isHost) return;
  // Not a hard block: a driver who went idle mid-race would never finish.
  if (raceRunningElsewhere() && !(G.confirmStartUntil > now())) {
    G.confirmStartUntil = now() + 4000;
    hud.info(t('info.confirmStart'), 4000);
    return;
  }
  G.confirmStartUntil = 0;
  const ids = net.members().filter((id) => id === net.selfId || net.peers.get(id)?.snaps.length);
  // Shuffle the grid.
  for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  const msg = { type: 'start', raceId: randomRoomCode(), startAt: now() + 5500, laps: RACE_LAPS, grid: ids.slice(0, 8), track: settings.track, weather: settings.weather };
  net.sendRace(msg);
  handleRaceMsg(msg, net.selfId);
}

function onRemoteFinish(m, from) {
  if (!G.net || !G.tracker || m?.raceId !== G.raceId || G.goWall === null) return;
  const elapsed = (now() - G.goWall) / 1000;
  const rtt = G.net.peers.get(from)?.rtt || 0;
  if (!finishClaimPlausible({ time: m.time, laps: G.tracker.laps, length: track.length, elapsed, tolerance: 1.5 + rtt / 1000 })) {
    console.warn('[net] rejected finish claim', { from, time: m.time, elapsed });
    return;
  }
  // Older builds send no best lap; a bad one only blanks that cell, the finish still counts.
  const best = bestLapPlausible({ best: m.best, time: m.time, laps: G.tracker.laps, length: track.length }) ? m.best : null;
  // Only count it once that peer's own snapshots show it past the line.
  G.pendingFin.set(from, { time: m.time, best, until: now() + 10000 });
}

/** Promote finish claims whose peer's (rate-limited) progress backs them up. */
function confirmFinishes() {
  if (!G.net || !G.tracker) return;
  const need = G.tracker.laps * track.length - 60;
  for (const [id, claim] of G.pendingFin) {
    const progress = G.net.peers.get(id)?.progress.value;
    if (progress !== null && progress !== undefined && progress >= need) {
      G.remoteFin.set(id, claim.time);
      G.remoteBest.set(id, claim.best);
      G.pendingFin.delete(id);
    } else if (now() > claim.until) {
      console.warn('[net] finish claim never confirmed by progress', { id, progress, need });
      G.pendingFin.delete(id);
    }
  }
}

/**
 * When everyone on the grid has left mid-race there is nothing left to
 * watch or finish: go back to the lobby. Returns true if it did.
 */
function abandonEmptyRace() {
  const net = G.net;
  if (!net || G.phase === 'free' || !G.raceId) return false;
  if (G.grid.some((id) => id === net.selfId || net.peers.has(id))) return false;
  hud.info(t('info.allLeft'), 3500);
  backToLobby();
  return true;
}

function backToLobby() {
  G.phase = 'free';
  G.tracker = null;
  G.raceId = null;
  G.grid = [];
  G.goWall = null;
  G.pendingFin.clear();
  if (G.player) G.player.autopilot = false;
  hud.setLights(0, false, false);
  // Hints shown for an abandoned countdown only fade after GO, which never comes.
  hud.showKeys(false);
  trackScene.setStartLights(0, false);
  refreshLobby();
  ui.show('lobby');
}

/**
 * Input: none (reads the current host). Output: none.
 * Why on every lobby refresh: the host is simply the lowest peer id, so it
 * can change whenever someone joins or leaves — and snapshot checks reject
 * karts that are off our course, so the whole room must drive the host's.
 * Never mid-race: the start message already fixed that race's course.
 */
function syncRoomTrack() {
  const net = G.net;
  if (!net || G.phase !== 'free') return;
  const want = net.isHost ? settings.track : net.peers.get(net.hostId)?.profile?.track;
  if (!want || !setTrack(want)) return;
  if (G.player) place(G.player, Math.floor(Math.random() * 6));
  rig.snap = true;
  hud.info(t('info.courseHost', { track: t(`track.${track.id}`) }) + (net.isHost ? '' : t('info.hostPick')), 2500);
}

function refreshLobby() {
  const net = G.net;
  if (!net) return;
  syncRoomTrack();
  const list = document.getElementById('lobby-list');
  const members = net.members();
  list.innerHTML = members.map((id) => {
    const me = id === net.selfId;
    const p = me ? profile() : net.peers.get(id)?.profile;
    if (!p) return '';
    const rtt = me ? t('lobby.me') : `${Math.round(net.peers.get(id).rtt || 0)} ms`;
    return `<li><i style="background:${p.color}"></i>${escapeHtml(p.name)}${id === net.hostId ? ` <small>${t('lobby.host')}</small>` : ''}<em>${rtt}</em></li>`;
  }).join('');
  const n = members.length;
  document.getElementById('lobby-status').textContent = n > 1
    ? t('lobby.count', { n }) + t(net.isHost ? 'lobby.hostReady' : 'lobby.guestReady')
    : t('lobby.alone');
  const start = document.getElementById('btn-start');
  start.disabled = !net.isHost;
  start.textContent = t(!net.isHost ? 'lobby.waitHost' : raceRunningElsewhere() ? 'lobby.startBusy' : 'lobby.start');
  hud.netStatus(t('lobby.netStatus', { code: escapeHtml(net.code), n }));
}

const PEER_STATES = ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed', 'unknown'];
/** Lobby connection-status panel: relays, TURN, per-peer link and recent errors. */
function renderNetDiag() {
  const net = G.net;
  if (!net) return;
  const d = net.diagnostics();
  const rows = [
    [t('diag.relay'), d.relaysTotal ? t('diag.relayCount', { open: d.relaysOpen, total: d.relaysTotal }) : t('diag.relayTrying')],
    [t('diag.turn'), t(d.turn ? 'diag.turnOn' : 'diag.turnOff')],
    ...d.peers.map((p) => [
      escapeHtml(p.name ?? `${p.id.slice(0, 6)}…`),
      [
        PEER_STATES.includes(p.state) ? t(`peer.${p.state}`) : escapeHtml(p.state),
        p.rtt ? `${Math.round(p.rtt)} ms` : null,
        p.lastSeen === null ? t('diag.noPos') : p.lastSeen > 2 ? t('diag.silent', { s: p.lastSeen.toFixed(0) }) : null,
        p.rejected ? t('diag.rejected', { n: p.rejected }) : null,
      ].filter(Boolean).join(' · '),
    ]),
    ...d.errors.map((e) => [t('diag.error'), `${escapeHtml(e.msg)} (${t('diag.ago', { s: e.ago.toFixed(0) })})`]),
  ];
  const warns = [];
  if (d.sinceJoin > 8 && d.relaysOpen === 0) warns.push(t('diag.warnRelay'));
  if (d.peers.some((p) => p.state === 'failed')) warns.push(t('diag.warnFailed'));
  else if (d.sinceJoin > 20 && d.relaysOpen > 0 && d.peers.length === 0) warns.push(t('diag.warnAlone'));
  document.getElementById('net-diag-body').innerHTML =
    `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` +
    warns.map((w) => `<p class="warn">${w}</p>`).join('');
  // Open the panel by itself the first time something looks wrong.
  if (warns.length && !G.diagOpened) { G.diagOpened = true; document.getElementById('net-diag').open = true; }
}

/**
 * Input: auto = true when triggered by shouldAutoRejoin.
 * Output: none; leaves and re-enters the same room code.
 * Why only between races: re-entering resets our kart and the room's view
 * of us, which must never happen to a grid that is racing.
 */
function rejoinRoom(auto) {
  const code = G.net?.code;
  // In flight: until the new session replaces it, the old one still reads
  // "alone for 30 s" every tick and would use up the retries at once.
  if (!code || G.phase !== 'free' || G.rejoining) return;
  if (auto) G.rejoins = (G.rejoins || 0) + 1;
  G.rejoining = true;
  hud.info(t(auto ? 'info.rejoinAuto' : 'info.rejoin'), 3000);
  joinOnline(code, { rejoin: true }).catch((err) => {
    console.error(err);
    hud.info(t('info.rejoinFailed'), 4000);
  }).finally(() => { G.rejoining = false; });
}

/**
 * Input: none (runs on its own 1 s timer). Output: none; may call rejoinRoom().
 * Why a timer, not the frame loop: the likeliest time to be waiting alone is
 * right after pasting the invite into a messenger, with this tab in the
 * background, where requestAnimationFrame stops and the retry never fired.
 */
function checkAlone() {
  const net = G.net;
  // Waiting alone happens in the lobby panel or free-roaming behind it
  // ("자유 주행하며 대기", where no panel is up) — check both.
  if (!net || G.phase !== 'free' || (ui.current !== 'lobby' && ui.current !== null)) return;
  const d = net.diagnostics();
  if (shouldAutoRejoin({ sinceJoin: d.sinceJoin, relaysOpen: d.relaysOpen, peers: d.peers.length, attempts: G.rejoins || 0 })) rejoinRoom(true);
}
setInterval(checkAlone, 1000);

function syncRemotes(dt) {
  const net = G.net;
  if (!net) return;
  G.diagTimer = (G.diagTimer || 0) + dt;
  if (G.diagTimer >= 1) {
    G.diagTimer = 0;
    if (ui.current === 'lobby') { renderNetDiag(); refreshLobby(); }
  }
  for (const [id, peer] of net.peers) {
    if (!peer.profile || !peer.snaps.length) continue;
    let e = G.entities.find((x) => x.id === id);
    if (!e) {
      e = new Entity({ id, name: peer.profile.name, color: peer.profile.color, number: peer.profile.number, suit: '#333', kind: 'remote' });
      G.entities.push(e);
    }
    const p = net.sample(id);
    if (!p) continue;
    // A kart that jumps (reset, reconnect, forged position) must not land a
    // hit on whoever is standing there.
    if (e.placed && Math.hypot(p.x - e.kart.x, p.z - e.kart.z) > 4) e.warpUntil = now() + 1000;
    e.placed = true;
    Object.assign(e.kart, { x: p.x, z: p.z, heading: p.heading, vx: p.vx, vz: p.vz, omega: p.omega, steer: p.steer, rpm: p.rpm, throttle: p.throttle, s: p.s, lateral: p.lateral });
    e.kart.progress = p.progress;
    // Drivers who joined after the start are not in this race.
    const spectator = G.phase !== 'free' && !G.grid.includes(id);
    if (spectator !== e.spectator) e.setSpectator(spectator);
    e.noCollide = spectator || now() < (e.warpUntil || 0);
    e.hidden = net.stale(id, 6000);
    e.model.root.visible = !e.hidden;
  }
  confirmFinishes();
  // Broadcast our kart at 20 Hz.
  G.sendTimer += dt;
  if (G.sendTimer >= 0.05 && G.player) {
    G.sendTimer = 0;
    const k = G.player.kart;
    const en = G.tracker?.entries.get('me');
    const flags = (G.grid.includes(net.selfId) ? 1 : 0) | (en?.finished ? 2 : 0);
    net.sendState([now(), k.x, k.z, k.heading, k.vx, k.vz, k.omega, k.steer, k.rpm, k.throttle, en ? en.progress : NO_PROGRESS, flags, k.s, k.lateral]);
  }
}

// ---------------------------------------------------------------- UI
const ui = {
  stack: [],
  current: null,
  show(name) {
    for (const s of document.querySelectorAll('#ui .panel')) s.hidden = s.id !== `scr-${name}`;
    this.current = name;
    document.getElementById('ui').classList.toggle('dim', name !== null && name !== 'main');
    updateTouch();
  },
  hide() {
    for (const s of document.querySelectorAll('#ui .panel')) s.hidden = true;
    this.current = null;
    document.getElementById('ui').classList.remove('dim');
    updateTouch();
  },
  push(name) { this.stack.push(this.current); this.show(name); },
  back() { const prev = this.stack.pop(); if (prev) this.show(prev); else this.hide(); },
};

function uiBlocksDriving() {
  return ui.current !== null && ui.current !== 'results';
}

function updateTouch() {
  const on = isTouch && G.mode !== 'attract' && !uiBlocksDriving();
  document.getElementById('touch').hidden = !on;
  document.body.classList.toggle('touch', isTouch);
}

function enterDriving() {
  audio.start();
  audio.setVolume(settings.volume);
  reapplyOrientation();
  ui.stack = [];
  ui.hide();
  hud.show(true);
}

function pause(on) {
  if (G.mode === 'attract') return;
  if (G.mode === 'online') {
    if (on) ui.show(G.phase === 'free' ? 'lobby' : 'pause');
    else enterDriving();
    return;
  }
  G.paused = on;
  if (on) ui.show('pause'); else enterDriving();
}

function toMenu() {
  history.replaceState(null, '', location.pathname + location.search);
  startAttract();
  // A trial just driven may have set a new record.
  updateCourseHint();
  ui.stack = [];
  ui.show('main');
}

document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
  const go = b.dataset.go;
  audio.start();
  if (go === 'race' || go === 'trial') startLocal(go);
  else if (go === 'online') { fillOnline(); ui.push('online'); }
  else if (go === 'main') { ui.stack = []; ui.show('main'); }
  else { if (go === 'settings') fillSettings(); ui.push(go); }
}));
document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => ui.back()));
document.getElementById('btn-resume').onclick = () => pause(false);
document.getElementById('btn-restart').onclick = () => (G.mode === 'online' ? backToLobby() : startLocal(G.mode));
document.getElementById('btn-quit').onclick = toMenu;
document.getElementById('btn-menu').onclick = toMenu;
document.getElementById('btn-again').onclick = () => {
  if (G.mode === 'online') {
    if (G.net?.isHost) G.net.sendRace({ type: 'lobby' });
    backToLobby();
  } else startLocal(G.mode);
};
document.getElementById('hud-pause').onclick = () => pause(true);
document.getElementById('hud-cam').onclick = () => cycleCamera();
document.getElementById('hud-orient').hidden = !isTouch;
document.getElementById('hud-orient').onclick = () => setOrientation(
  buttonTarget(settings.orientation, !!document.fullscreenElement, matchMedia('(orientation: portrait)').matches));

const RELOCK_HINT = t('info.relock');
/**
 * Re-take the chosen orientation when driving starts: leaving fullscreen (back
 * gesture) drops the lock. Fullscreen needs a user gesture, and online races
 * also start from a network message, so without one just say how to restore it.
 */
function reapplyOrientation() {
  if (!isTouch || settings.orientation === 'auto' || document.fullscreenElement) return;
  if (navigator.userActivation && !navigator.userActivation.isActive) {
    hud.info(RELOCK_HINT, 3500);
    return;
  }
  applyOrientation(settings.orientation).then((ok) => { if (!ok) hud.info(RELOCK_HINT, 3500); });
}

/** Lock the phone to `target` and remember it; tells the player when the browser can't. */
async function setOrientation(target) {
  const ok = await applyOrientation(target);
  if (ok) {
    settings.orientation = target;
    saveSettings();
  }
  document.getElementById('set-orient').value = settings.orientation;
  hud.info(ok ? t('info.orient', { o: t(`orient.${target}`) }) : t('info.orientNo'), ok ? 1400 : 3500);
}

// Online form.
const swatches = document.getElementById('colors');
COLORS.forEach((c) => {
  const b = document.createElement('button');
  b.style.background = c;
  b.setAttribute('aria-label', c);
  b.onclick = () => { settings.color = c; saveSettings(); fillOnline(); };
  swatches.appendChild(b);
});
function fillOnline() {
  const name = document.getElementById('in-name');
  if (!settings.name) settings.name = `Driver${Math.floor(Math.random() * 900 + 100)}`;
  name.value = settings.name;
  [...swatches.children].forEach((b, i) => b.classList.toggle('on', COLORS[i] === settings.color));
  const m = location.hash.match(/room=([A-Z0-9]{5})/i);
  if (m) document.getElementById('in-room').value = m[1].toUpperCase();
}
document.getElementById('btn-join').onclick = () => {
  settings.name = document.getElementById('in-name').value.trim().slice(0, 14) || settings.name;
  saveSettings();
  let code = document.getElementById('in-room').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 5) code = randomRoomCode();
  audio.start();
  joinOnline(code).catch((err) => {
    console.error(err);
    hud.info(t('online.startFailed'), 4000);
  });
};
document.getElementById('btn-lang').onclick = () => {
  const next = getLang() === 'ko' ? 'en' : 'ko';
  // A ?lang= in the URL would override the saved choice on reload, so drop
  // it once saved; with storage blocked the URL carries the choice instead.
  const url = new URL(location.href);
  if (saveLang(next)) url.searchParams.delete('lang');
  else url.searchParams.set('lang', next);
  // Changing only the hash (or nothing) would not reload.
  if (url.search === location.search) location.reload();
  else location.replace(url);
};
document.getElementById('btn-start').onclick = () => hostStart();
document.getElementById('btn-freeroam').onclick = () => { enterDriving(); hud.showKeys(true, 8000); };
document.getElementById('btn-leave').onclick = toMenu;
document.getElementById('btn-rejoin').onclick = () => rejoinRoom(false);
// Portals such as itch.io run the game in an iframe on their own file host,
// whose URL is not a page anyone can open, and they do not pass a #room hash
// into the frame. Invites from there point at the public web build instead;
// both join the same rooms (same app id and relays).
const PUBLIC_URL = 'https://jeiel85.github.io/dusk-kart/';
const embedded = (() => { try { return window.top !== window.self; } catch { return true; } })();
registerServiceWorker(navigator, window, embedded);
setupInstallButton({
  button: document.getElementById('btn-install'),
  note: document.getElementById('install-note'),
  win: window,
  nav: navigator,
  embedded,
  iosHint: () => t('main.installIos'),
});
const inviteUrl = (code) => `${embedded ? PUBLIC_URL : location.origin + location.pathname}#room=${code}`;
document.getElementById('btn-copy').onclick = async () => {
  const url = inviteUrl(G.net?.code);
  const box = document.getElementById('invite-box');
  try {
    await navigator.clipboard.writeText(url);
    box.hidden = true;
    hud.info(t(embedded ? 'lobby.copiedWeb' : 'lobby.copied'));
  } catch {
    // Clipboard access is often denied inside an embedding iframe: show the link to copy by hand.
    const field = document.getElementById('invite-url');
    field.value = url;
    box.hidden = false;
    field.focus();
    field.select();
  }
};

// Settings form.
function fillSettings() {
  document.getElementById('set-camera').value = settings.camera;
  document.getElementById('set-blur').value = settings.motionBlur;
  document.getElementById('set-shake').value = settings.cameraShake;
  document.getElementById('set-lens').checked = settings.lensDistortion;
  document.getElementById('set-mode').value = settings.driveMode;
  document.getElementById('set-steer').value = settings.steerSens;
  document.getElementById('set-volume').value = settings.volume;
  const auto = document.querySelector('#set-quality option[value=auto]');
  auto.textContent = t('set.quality.autoNow', { q: t(`quality.${settings.quality}`) });
  document.getElementById('set-quality').value = settings.qualityAuto ? 'auto' : settings.quality;
  document.getElementById('set-orient').value = settings.orientation;
}
document.getElementById('set-camera').onchange = (e) => { settings.camera = e.target.value; rig.setMode(settings.camera); saveSettings(); };
document.getElementById('set-blur').oninput = (e) => { settings.motionBlur = Number(e.target.value); saveSettings(); };
document.getElementById('set-shake').oninput = (e) => { settings.cameraShake = Number(e.target.value); rig.shakeScale = settings.cameraShake; saveSettings(); };
document.getElementById('set-lens').onchange = (e) => { settings.lensDistortion = e.target.checked; saveSettings(); };
document.getElementById('set-mode').onchange = (e) => setDriveMode(e.target.value);
document.getElementById('set-steer').oninput = (e) => { settings.steerSens = Number(e.target.value); saveSettings(); };

// Control mode picker on the main menu.
const modeRow = document.getElementById('mode-pick');
for (const m of DRIVE_MODES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.mode = m;
  b.textContent = t(`drive.${m}`);
  b.onclick = () => setDriveMode(m);
  modeRow.appendChild(b);
}
function setDriveMode(m) {
  if (!DRIVE_MODES.includes(m)) return;
  settings.driveMode = m;
  saveSettings();
  for (const b of modeRow.children) b.classList.toggle('on', b.dataset.mode === m);
  document.getElementById('mode-hint').textContent = t(`hint.${m}`);
  document.getElementById('set-mode').value = m;
}
setDriveMode(settings.driveMode);

// Weather picker on the main menu. The menu runs over the attract loop, so
// the change shows (and sounds) straight away.
const weatherRow = document.getElementById('weather-pick');
for (const w of WEATHERS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.weather = w;
  b.textContent = t(`weather.${w}`);
  b.onclick = () => pickWeather(w);
  weatherRow.appendChild(b);
}
function pickWeather(w) {
  if (!WEATHERS.includes(w)) return;
  settings.weather = w;
  saveSettings();
  for (const b of weatherRow.children) b.classList.toggle('on', b.dataset.weather === w);
  document.getElementById('weather-hint').textContent = t(`hint.${w}`);
  // The record shown under the course is per weather.
  updateCourseHint();
  if (G.mode === 'attract') setWeather(w);
}

// Course picker on the main menu; like the weather, it shows at once behind the menu.
const trackRow = document.getElementById('track-pick');
for (const id of TRACK_IDS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.track = id;
  b.textContent = t(`track.${id}`);
  b.onclick = () => pickTrack(id);
  trackRow.appendChild(b);
}
/** Course hint plus the time-trial record for the chosen course and weather. */
function updateCourseHint() {
  const id = settings.track;
  const best = savedBest(id, settings.weather);
  const rec = best === null ? '' : t('hint.record', { w: t(`weather.${settings.weather}`), t: fmtTime(best) });
  document.getElementById('track-hint').textContent = t(`hint.${id}`) + rec + t('hint.trackOnline');
}

function pickTrack(id) {
  if (!TRACK_IDS.includes(id)) return;
  settings.track = id;
  saveSettings();
  for (const b of trackRow.children) b.classList.toggle('on', b.dataset.track === id);
  updateCourseHint();
  // The attract field is spread around the old course: restart it on the new one.
  if (G.mode === 'attract' && track.id !== id) startAttract();
}
pickTrack(settings.track);
// After the course picker: its hint must exist first.
pickWeather(settings.weather);
document.getElementById('set-volume').oninput = (e) => { settings.volume = Number(e.target.value); audio.setVolume(settings.volume); saveSettings(); };
document.getElementById('set-orient').onchange = (e) => setOrientation(e.target.value);
document.getElementById('set-quality').onchange = (e) => {
  // "Auto" keeps the current preset; the tuner starts watching from the next load.
  if (e.target.value === 'auto') {
    settings.qualityAuto = true;
    settings.qualityCeiling = 'high';
    saveSettings();
    return;
  }
  settings.quality = e.target.value;
  settings.qualityAuto = false;
  saveSettings();
  location.reload();
};

function cycleCamera() {
  const i = CAMERA_MODES.indexOf(rig.mode);
  rig.setMode(CAMERA_MODES[(i + 1) % CAMERA_MODES.length]);
  hud.info(t(`cam.${rig.mode}`));
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && (G.mode === 'race' || G.mode === 'trial') && !G.paused && G.phase !== 'done') pause(true);
});

// ---------------------------------------------------------------- frame
let last = performance.now();
const listener = { position: new THREE.Vector3(), forward: new THREE.Vector3() };
const rainCam = new THREE.Vector3();

/**
 * Online races run on the shared wall clock, not on simTime: simTime stalls
 * with the tab (hidden, throttled, dropped frames) and would otherwise start
 * the lights late and credit the stalled seconds to the lap times.
 */
function syncRaceClock() {
  if (G.mode !== 'online' || G.goWall === null) return;
  const goTime = G.simTime - (now() - G.goWall) / 1000;
  if (G.phase === 'grid' || Math.abs(goTime - G.goTime) > 0.05) {
    G.goTime = goTime;
    G.lightsStart = goTime - 5.4;
  }
}

function frame(nowMs) {
  requestAnimationFrame(frame);
  const rawDt = (nowMs - last) / 1000;
  const dt = Math.min(0.1, Math.max(0, rawDt));
  last = nowMs;
  // A hidden page has no meaningful frame rate (and dev tools step it by hand).
  if (!G.glLost && !document.hidden && governor.sample(rawDt) !== null) resize();
  if (tuner) tuneQuality(rawDt);
  const followK = G.follow?.kart;
  input.update(dt, followK ? followK.speed : 0);

  if (G.mode !== 'attract') {
    if (input.consume('pause')) pause(!(G.paused || uiBlocksDriving()));
    if (input.consume('camera')) cycleCamera();
    if (input.consume('help')) hud.toggleKeys();
    if (input.consume('reset') && G.player && G.simTime - G.lastReset > 1 && G.phase !== 'grid') {
      G.lastReset = G.simTime;
      resetKart(G.player);
    }
  }
  if (input.consume('mute')) hud.info(t(audio.toggleMute() ? 'info.mute' : 'info.unmute'));
  input.endFrame();
  hud.keyGuide(input.device);

  syncRaceClock();
  if (!G.paused) {
    for (const e of G.entities) if (e.kart.impact !== undefined) e.kart.impact = 0;
    G.acc += dt;
    let n = 0;
    while (G.acc >= STEP && n < 60) { simStep(STEP); G.acc -= STEP; n++; }
    if (n === 60) G.acc = 0;
  }
  syncRemotes(dt);
  updateGhost();
  updateRaceFlow();

  // Render poses.
  const alpha = G.paused ? 1 : clamp(G.acc / STEP, 0, 1);
  for (const e of G.entities) {
    e.model.setFirstPerson(false);
    if (!e.hidden) e.model.update(e.pose(alpha, G.simTime));
  }
  if (G.ghost?.model.root.visible) G.ghost.model.update(G.ghost.pose(1, G.simTime));

  // Tyre marks.
  for (const e of G.entities) {
    if (e.kind === 'remote' || e.hidden) continue;
    const k = e.kart;
    k.wheels.forEach((w, i) => {
      const s = w.sliding ? clamp((w.slip - 1.2) / 4, 0, 1) : 0;
      // Water keeps the tyres from laying down much rubber.
      skid.add(`${e.id}${i}`, w.x, w.z, 0, 0, i < 2 ? 0.12 : 0.19, s * (G.weather === 'rain' ? 0.25 : 0.7));
    });
  }

  // Attract mode: cut between karts and cameras.
  if (G.mode === 'attract') {
    G.attractTimer += dt;
    if (G.attractTimer > 8) {
      G.attractTimer = 0;
      const i = (G.entities.indexOf(G.follow) + 2) % G.entities.length;
      G.follow = G.entities[i];
      rig.setMode(rig.mode === 'helmet' ? 'chase' : 'helmet');
    }
  }

  const f = G.follow;
  if (f) {
    const k = f.kart;
    const pose = f.kind === 'remote' ? { heading: k.heading } : f.pose(alpha, G.simTime);
    rig.update(dt, f.model, k, pose.heading);
    sun.target.position.set(pose.x ?? k.x, 0, pose.z ?? k.z);
    sun.position.copy(sun.target.position).addScaledVector(sunDir, 80);
    if (k.wheels) audio.update(k);
    rig.camera.getWorldPosition(listener.position);
    rig.camera.getWorldDirection(listener.forward);
    audio.updateOthers(listener, G.entities.filter((e) => e !== f && !e.hidden).map((e) => ({ id: e.id, x: e.kart.x, z: e.kart.z, rpm: e.kart.rpm, throttle: e.kart.throttle })));
  }

  trackScene.update(G.simTime);
  rig.camera.getWorldPosition(rainCam);
  rain.update(dt, rainCam);
  updateHud();
  hud.tick();
  if (!G.glLost) {
    const lens = rig.lens(f ? f.kart : { speed: 0 }, settings);
    // Beads only on the helmet action cam: the chase views have no lens to wet.
    lens.rain = G.weather === 'rain' && rig.mode === 'helmet' ? 1 : 0;
    lens.speed = f ? f.kart.speed : 0;
    post.render(G.simTime, lens);
  }
}


/** Feed the auto-quality tuner while a race is really being driven; save its verdict for the next load. */
function tuneQuality(rawDt) {
  const driving = (G.mode === 'race' || G.mode === 'trial' || G.mode === 'online') && G.phase === 'go'
    && !G.paused && !uiBlocksDriving() && !document.hidden && !G.glLost;
  const v = tuner.sample(rawDt, driving, governor.scale);
  if (!v) return;
  const up = QUALITY_STEPS.indexOf(v.quality) > QUALITY_STEPS.indexOf(settings.quality);
  settings.quality = v.quality;
  settings.qualityCeiling = v.ceiling;
  saveSettings();
  hud.info(up
    ? t('info.qualityUp', { q: t(`quality.${v.quality}`) })
    : t('info.qualityDown', { q: t(`quality.${v.quality}`) }), 4500);
}

function updateRaceFlow() {
  // `t` is the i18n function here; shadowing it made t('race.go') throw at GO (#17).
  const now = G.simTime;
  if (G.phase === 'grid') {
    const lit = Math.floor(now - G.lightsStart) + 1;
    const n = clamp(lit, 0, 5);
    if (now >= G.lightsStart && n !== G.lightsShown) {
      G.lightsShown = n;
      if (n > 0) audio.beep(440, 0.15, 0.15);
    }
    trackScene.setStartLights(now >= G.lightsStart ? n : 0, false);
    hud.setLights(now >= G.lightsStart ? n : 0, false, true);
    if (now >= G.goTime) {
      G.phase = 'go';
      audio.beep(880, 0.35, 0.2);
      hud.flash(t('race.go'), 900, 'good');
      hud.fadeKeys(5000);
      trackScene.setStartLights(0, true);
      hud.setLights(0, true, true);
      G.greenUntil = now + 1.5;
    }
  } else if (G.greenUntil && now > G.greenUntil) {
    G.greenUntil = 0;
    trackScene.setStartLights(0, false);
    hud.setLights(0, false, false);
  }

  // Online spectators never finish themselves: show them the table once
  // every racer still connected is done.
  const spectating = G.mode === 'online' && G.phase === 'go' && G.finishAt === null && G.net && !G.grid.includes(G.net.selfId);
  if (spectating) {
    const rows = raceRows();
    if (rows.length && rows.every((r) => r.finished)) G.finishAt = now - 4;
  }
  if (G.phase === 'go' && G.finishAt !== null && G.mode !== 'trial') {
    const allDone = raceRows().every((r) => r.finished);
    if (!G.resultsShown) {
      if (allDone || now - G.finishAt > 4) showResults();
    } else if (ui.current === 'results' && !G.finalShown) {
      // Keep the table live while the rest of the field finishes.
      // The final table must always be drawn, even within the same tick.
      if (allDone) G.finalShown = true;
      if (allDone || Math.floor(now * 2) !== G.lastResTick) { G.lastResTick = Math.floor(now * 2); showResults(); }
    }
  }

  // Wrong-way warning.
  const me = G.tracker?.entries.get(G.player ? 'me' : '');
  if (me && me.wrongWay > 1.2 && G.simTime - G.wrongShown > 1.5) {
    G.wrongShown = G.simTime;
    hud.flash(t('info.wrongWay'), 1200, 'warn');
  }
}

function updateHud() {
  if (G.mode === 'attract' || !G.player) return;
  const k = G.player.kart;
  const en = G.tracker?.entries.get('me');
  const rt = G.simTime - G.goTime;
  const racing = G.tracker && G.mode !== 'trial';
  const rows = racing ? raceRows() : [];
  hud.update({
    pos: racing ? rows.findIndex((r) => r.me) + 1 : 0,
    total: rows.length,
    lap: en ? Math.max(1, en.lap) : 1,
    laps: G.tracker ? G.tracker.laps : 0,
    cur: en && en.lapStart !== null && !en.finished && G.phase === 'go' ? rt - en.lapStart : null,
    last: en?.lastLap ?? null,
    // Trial: the saved record (the ghost), which no session lap can be below.
    best: (G.mode === 'trial' ? G.ghostBestTime : en?.bestLap) ?? null,
    kmh: k.speed * 3.6,
    rpm: k.rpm,
  });
  hud.standings(racing ? rows.map((r) => ({ ...r })) : []);
  const dots = G.entities.filter((e) => !e.hidden).map((e) => ({ x: e.kart.x, z: e.kart.z, color: e.color, me: e.kind === 'player' }));
  if (G.ghost?.model.root.visible) dots.push({ x: G.ghost.kart.x, z: G.ghost.kart.z, color: 'rgba(160,225,255,0.7)' });
  hud.drawMap(dots.sort((a, b) => (a.me ? 1 : 0) - (b.me ? 1 : 0)));
}

// Dev-only: save screenshots of the running game to docs/ (see vite.config.js).
if (import.meta.env.DEV) {
  window.__shot = async (name) => {
    post.render(G.simTime, rig.lens(G.follow ? G.follow.kart : { speed: 0 }, settings));
    const data = canvas.toDataURL('image/jpeg', 0.9);
    const r = await fetch('/__shot', { method: 'POST', body: JSON.stringify({ name, data }) });
    return r.status;
  };
  window.__game = G;
  window.__ui = ui;
  window.__startLocal = startLocal;
  window.__rig = rig;
  window.__frame = frame;
  window.__scene = scene;
}

// ---------------------------------------------------------------- boot
startAttract();
const roomInHash = location.hash.match(/room=([A-Z0-9]{5})/i);
if (params.get('mode') === 'race' || params.get('mode') === 'trial') startLocal(params.get('mode'));
else if (params.get('demo')) ui.hide();
else if (roomInHash) { fillOnline(); ui.show('online'); }
else ui.show('main');
if (CAMERA_MODES.includes(params.get('cam'))) rig.setMode(params.get('cam'));
requestAnimationFrame((t) => { last = t; frame(t); });
setTimeout(() => document.getElementById('boot').classList.add('gone'), 300);
