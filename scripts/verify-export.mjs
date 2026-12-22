// Export smoke test: drives a running build of the instrument in a headless
// Chrome, saves every export the app offers — video, SVG, colour-plate SVG,
// PNG, preset and recipe — and checks what lands on disk.
//
// The Node-only checks (vitest, tsc, eslint, vite build) never execute the
// p5 / DOM / download paths, so a broken export can pass all of them. This
// script is the check that does execute those paths. It is black-box: it
// clicks the same buttons a person would and draws from Chrome's fake
// microphone (fed a sound file the script writes; see fakeMicWav), so it runs
// unchanged against the dev server, a local `vite preview`, or a Workers
// preview URL (a production build, where the dev-only window.__sc seam does
// not exist).
//
// Each export must start exactly one download, named the way the app names
// that export, and the file must decode as what it claims to be: the SVGs parse
// as XML and hold drawn marks, the PNG and the video decode in the browser, the
// preset carries every setting of every band, and the recipe validates, holds
// real spectrum frames and matches its contentHash.
//
// Run:
//   pnpm dev                                         # in another terminal
//   pnpm verify:export                               # drives http://localhost:5173/
//   BASE_URL=https://<preview-host>/ pnpm verify:export
//
// Env:
//   BASE_URL                 App to drive (default http://localhost:5173/).
//   CHROME_PATH              Chrome binary (default: macOS Google Chrome).
//   CF_ACCESS_CLIENT_ID      Cloudflare Access service token, for a preview
//   CF_ACCESS_CLIENT_SECRET  URL behind Access. Set both or neither.
//   RECORD_MS                How long to draw before stopping the video, in ms:
//                            a whole number, 1 to 999999 (default 3000). The
//                            drawing goes on while the video is saved and
//                            checked, so it lasts at least 1.5 s longer.
//   KEEP_DOWNLOADS=1         Keep the saved files and print where they are.
//
// Every request to an origin other than BASE_URL's is aborted, so the Access
// token is never sent anywhere else and the Web Analytics beacon never counts
// a smoke run as a visit. The service worker is bypassed: it would fetch the
// app without the token.
//
// Requires puppeteer-core (devDependency). Exits 1 when an export is missing
// or malformed, 2 on a usage error.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { BAND_CONFIG, bandNames } from '../src/core/bands.js';
import { isValidPreset } from '../src/core/preset.js';
import { computeContentHash, deserializeRecipe, isValidRecipe } from '../src/core/recipe.js';

const BASE_URL = process.env.BASE_URL || 'http://localhost:5173/';
const CHROME =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RECORD_MS = Number(process.env.RECORD_MS || '3000');
const CLIENT_ID = process.env.CF_ACCESS_CLIENT_ID || '';
const CLIENT_SECRET = process.env.CF_ACCESS_CLIENT_SECRET || '';
const KEEP_DOWNLOADS = process.env.KEEP_DOWNLOADS === '1';
const DOWNLOAD_TIMEOUT_MS = 30000;
// After an export's download starts, how long to watch for a second, stray one
// before going on. One that starts after that, while the run is still going,
// is reported at the end.
const SETTLE_MS = 1500;
// Bins per recorded spectrum frame (p5.FFT(0.9, 512) in src/main.js).
const SPECTRUM_BINS = 512;

let appOrigin;
try {
  appOrigin = new URL(BASE_URL).origin;
} catch {
  console.error(`BASE_URL is not a URL: ${BASE_URL}`);
  process.exit(2);
}
if (Boolean(CLIENT_ID) !== Boolean(CLIENT_SECRET)) {
  console.error('Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither.');
  process.exit(2);
}
if (!/^[1-9]\d{0,5}$/.test(process.env.RECORD_MS || '3000')) {
  console.error(
    `RECORD_MS is not a whole number of milliseconds from 1 to 999999: ${process.env.RECORD_MS}`
  );
  process.exit(2);
}
const accessHeaders = CLIENT_ID
  ? { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': CLIENT_SECRET }
  : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until predicate() is true, or fail after timeoutMs with `what`. */
async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${what} within ${timeoutMs} ms`);
    await sleep(100);
  }
}

// --- Fake microphone --------------------------------------------------------
// On its own, Chrome's fake microphone beeps for 20 ms every 500 ms and is
// silent in between. The default afterimage ("moment") mode saves only the
// latest frame as SVG and the fading canvas as PNG, so whether they held any
// marks was left to when the drawing stopped against the beeps; one run saved
// them empty. The script instead writes a WAV for Chrome to loop as the
// microphone: one tone in each band, all sounding at once, so the microphone
// is never silent. Each tone glides up and down across the middle of its
// band, on its own period, so the sound keeps changing rather than holding
// still like the steady noise Chrome's noise suppression removes. Most of the
// periods do not divide the length of the file, so where it loops, those tones
// jump back to the start of their glide; they do not fall silent there.

const FAKE_MIC_RATE = 48000;
const FAKE_MIC_SECONDS = 4;

/** A 16-bit mono PCM WAV of one gliding tone per band. */
function fakeMicWav() {
  const samples = FAKE_MIC_RATE * FAKE_MIC_SECONDS;
  const tones = BAND_CONFIG.map(({ freq: [low, high] }, i) => ({
    // The middle half of the band on a log scale, clear of its edges.
    low: low * Math.pow(high / low, 0.25),
    high: low * Math.pow(high / low, 0.75),
    period: 1 + i * 0.37, // seconds per glide up and back
    phase: 0,
  }));
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(FAKE_MIC_RATE, 24);
  wav.writeUInt32LE(FAKE_MIC_RATE * 2, 28); // bytes per second
  wav.writeUInt16LE(2, 32); // bytes per frame
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(samples * 2, 40);
  for (let n = 0; n < samples; n++) {
    const t = n / FAKE_MIC_RATE;
    let sum = 0;
    for (const tone of tones) {
      const glide = 1 - Math.abs(((t / tone.period) % 1) * 2 - 1); // 0 → 1 → 0
      const freq = tone.low * Math.pow(tone.high / tone.low, glide);
      tone.phase += (2 * Math.PI * freq) / FAKE_MIC_RATE;
      sum += Math.sin(tone.phase);
    }
    wav.writeInt16LE(Math.round((sum / tones.length) * 0.9 * 32767), 44 + n * 2);
  }
  return wav;
}

// --- What each export must look like ----------------------------------------
// The checks that need a real decoder run in the page (DOMParser, image and
// video decoding); `page` is the app's page, set once it has loaded.

let page;

/**
 * Parse an SVG in the browser and count what it draws. Marks are shapes with
 * geometry to draw — not an empty <path/>, a zero-sized rect or a NaN
 * coordinate — other than a rectangle covering the whole canvas (the
 * background).
 */
function inspectSvg(text) {
  return page.evaluate((source) => {
    const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
    if (doc.getElementsByTagName('parsererror').length > 0) return { parseError: true };
    const root = doc.documentElement;
    if (root.localName !== 'svg') return { rootName: root.localName };
    const width = parseFloat(root.getAttribute('width'));
    const height = parseFloat(root.getAttribute('height'));
    const shapeSelector = 'path, rect, circle, ellipse, line, polyline, polygon';
    const num = (el, name) => parseFloat(el.getAttribute(name) ?? '0');
    const hasGeometry = (el) => {
      switch (el.localName) {
        case 'path': {
          // A path draws only with a command after its moveto; checked after
          // NaN/Infinity, whose letters would pass for commands.
          const d = el.getAttribute('d') || '';
          return !/NaN|Infinity/.test(d) && /[LHVCSQTAlhvcsqta]/.test(d);
        }
        case 'rect':
          return num(el, 'width') > 0 && num(el, 'height') > 0;
        case 'circle':
          return num(el, 'r') > 0;
        case 'ellipse':
          return num(el, 'rx') > 0 && num(el, 'ry') > 0;
        case 'line': {
          const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((name) => num(el, name));
          return [x1, y1, x2, y2].every(Number.isFinite) && (x1 !== x2 || y1 !== y2);
        }
        default: {
          // polyline, polygon: at least two points, every coordinate a number.
          const coords = (el.getAttribute('points') || '')
            .trim()
            .split(/[\s,]+/)
            .filter(Boolean);
          return coords.length >= 4 && coords.map(Number).every(Number.isFinite);
        }
      }
    };
    const isMark = (el) =>
      hasGeometry(el) &&
      !(
        el.localName === 'rect' &&
        parseFloat(el.getAttribute('width')) >= width &&
        parseFloat(el.getAttribute('height')) >= height
      );
    const marks = [...root.querySelectorAll(shapeSelector)].filter(isMark).length;
    const layers = [...root.querySelectorAll('g')].filter(
      (g) => g.getAttribute('inkscape:groupmode') === 'layer'
    );
    const marksInLayers = layers.reduce(
      (sum, g) => sum + [...g.querySelectorAll(shapeSelector)].filter(isMark).length,
      0
    );
    return { rootName: 'svg', width, height, marks, layers: layers.length, marksInLayers };
  }, text);
}

async function checkSvg(buf) {
  const svg = await inspectSvg(buf.toString('utf8'));
  if (svg.parseError) throw new Error('not well-formed XML');
  if (svg.rootName !== 'svg') throw new Error(`root element is <${svg.rootName}>, not <svg>`);
  if (svg.marks === 0) throw new Error('nothing drawn besides the background');
  return `${svg.width}x${svg.height}, ${svg.marks} marks`;
}

/** The colour-plate document: its marks must sit inside the plate layers. */
async function checkPlates(buf) {
  const svg = await inspectSvg(buf.toString('utf8'));
  if (svg.parseError) throw new Error('not well-formed XML');
  if (svg.rootName !== 'svg') throw new Error(`root element is <${svg.rootName}>, not <svg>`);
  if (svg.layers === 0) throw new Error('no plate layers');
  if (svg.marksInLayers === 0) throw new Error('the plate layers hold no marks');
  return `${svg.layers} plates, ${svg.marksInLayers} marks`;
}

/** Decode the image in the browser; it must have a size and non-black pixels. */
async function checkPng(buf) {
  const image = await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    try {
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      let lit = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] || data[i + 1] || data[i + 2]) lit++;
      return { width: bitmap.width, height: bitmap.height, lit };
    } catch (err) {
      return { error: String(err) };
    }
  }, buf.toString('base64'));
  if (image.error) throw new Error(`does not decode as PNG: ${image.error}`);
  if (image.lit === 0) throw new Error(`${image.width}x${image.height} and entirely black`);
  return `${image.width}x${image.height}, ${image.lit} lit pixels`;
}

// Every setting a preset saves (collectRenderParams in src/params.js) and
// loading it restores (applyPresetToUi in src/export.js), with its type.
const RING_SETTINGS = { enabled: 'boolean', gain: 'number', threshold: 'number' };
const DIFF_SETTINGS = { ...RING_SETTINGS, color: 'string' };
const BAND_SETTINGS = {
  enabled: 'boolean',
  color: 'string',
  drawFunc: 'string',
  stroke: 'number',
  alpha: 'number',
  gain: 'number',
  threshold: 'number',
  intensityGain: 'number',
  angleSpeed: 'number',
};

/** The keys of `settings` that `obj` lacks or holds with the wrong type. */
function lacking(obj, settings, prefix) {
  return Object.entries(settings)
    .filter(([key, type]) => {
      const value = obj[key];
      return typeof value !== type || (type === 'number' && !Number.isFinite(value));
    })
    .map(([key]) => `${prefix}.${key}`);
}

/** The preset must validate and carry every setting, of every band too. */
function checkPresetBody(preset, what) {
  if (!isValidPreset(preset)) throw new Error(`isValidPreset rejects the ${what}`);
  const gaps = [
    ...(typeof preset.sculptureMode === 'boolean' ? [] : ['sculptureMode']),
    ...lacking(preset.spectrumRing, RING_SETTINGS, 'spectrumRing'),
    ...lacking(preset.spectrumDiff, DIFF_SETTINGS, 'spectrumDiff'),
    ...bandNames().flatMap((name) => {
      const band = preset.bands[name];
      return band && typeof band === 'object'
        ? lacking(band, BAND_SETTINGS, `bands.${name}`)
        : [`bands.${name}`];
    }),
  ];
  if (gaps.length > 0) throw new Error(`the ${what} lacks ${gaps.join(', ')}`);
}

function checkPreset(buf) {
  const preset = JSON.parse(buf.toString('utf8'));
  checkPresetBody(preset, 'preset');
  return `version ${preset.version}, ${bandNames().length} bands`;
}

/**
 * The recipe must validate, hold the recorded spectrum (full frames of 0..255
 * bins, not all silent) and carry a contentHash that matches its content.
 */
async function checkRecipe(buf) {
  const recipe = await deserializeRecipe(new Uint8Array(buf));
  if (!isValidRecipe(recipe)) throw new Error('isValidRecipe rejects it');
  checkPresetBody(recipe.params, 'recipe params');
  const frames = recipe.spectrumHistory;
  const badFrame = frames.findIndex(
    (frame) =>
      frame.length !== SPECTRUM_BINS ||
      !frame.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)
  );
  if (badFrame >= 0) throw new Error(`frame ${badFrame} is not ${SPECTRUM_BINS} bins of 0..255`);
  if (!frames.some((frame) => frame.some((v) => v > 0))) {
    throw new Error('every spectrum frame is silent');
  }
  const stamped = recipe.metadata && recipe.metadata.contentHash;
  if (!stamped) throw new Error('no contentHash');
  const recomputed = await computeContentHash(recipe);
  if (recomputed !== stamped) throw new Error(`contentHash ${stamped} != ${recomputed}`);
  return `${frames.length} frames, ${stamped.slice(0, 19)}…`;
}

/** Decode the recording in the browser; its first frame must render. */
async function checkVideo(buf, name) {
  const type = name.endsWith('.webm') ? 'video/webm' : name.endsWith('.mp4') ? 'video/mp4' : null;
  if (!type) throw new Error('neither .webm nor .mp4');
  const video = await page.evaluate(
    async (base64, mime) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const el = document.createElement('video');
      el.muted = true;
      try {
        return await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ error: 'no frame decoded within 10 s' }), 10000);
          el.addEventListener('loadeddata', () => {
            clearTimeout(timer);
            resolve({ width: el.videoWidth, height: el.videoHeight });
          });
          el.addEventListener('error', () => {
            clearTimeout(timer);
            resolve({ error: el.error ? `media error ${el.error.code}` : 'media error' });
          });
          el.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    buf.toString('base64'),
    type
  );
  if (video.error) throw new Error(`does not decode: ${video.error}`);
  if (!video.width || !video.height) throw new Error('decodes without a picture');
  return `${video.width}x${video.height}, first frame decoded`;
}

// --- Browser ----------------------------------------------------------------

const downloadDir = await mkdtemp(join(tmpdir(), 'sc-export-'));
let browser;

// Downloads are saved under their GUID; downloadWillBegin carries the name the
// app gave the file. Every download is tracked from its start, so each one is
// attributed to the export whose click started it.
const started = []; // { guid, name } in the order downloads began
const ended = new Map(); // guid -> 'completed' | 'canceled'
const attributed = new Set(); // guids counted against an export
const attribute = (downloads) => downloads.forEach(({ guid }) => attributed.add(guid));

const failures = [];
const dialogs = [];
const pageErrors = [];
const blockedOrigins = new Set();

// The names the app gives each export (src/core/filename.js and src/export.js).
// Matching the whole name, not only the extension, keeps a stray download that
// another export started late from passing as this export's file.
const DRAWING_NAME = String.raw`^sc-(?:mic|file)-.*-f\d+`;
const EXPORT_NAMES = {
  video: new RegExp(`${DRAWING_NAME}\\.(?:webm|mp4)$`),
  svg: new RegExp(`${DRAWING_NAME}\\.svg$`),
  plates: new RegExp(`${DRAWING_NAME}-plate\\[plates\\]\\.svg$`),
  png: new RegExp(`${DRAWING_NAME}\\.png$`),
  preset: /^sc-preset-\d+\.json$/,
  recipe: /^sc-recipe-\d+\.json(?:\.gz)?$/,
};

/**
 * Run one export: trigger() must start exactly one download, whose name
 * matches expectedName and whose file passes check(). A failure is recorded,
 * not thrown, so every export is tried.
 */
async function expectExport(label, trigger, expectedName, check) {
  try {
    const mark = started.length;
    try {
      await trigger();
    } finally {
      // If the click itself failed, what it had already started is still this
      // export's, not a stray.
      attribute(started.slice(mark));
    }
    await waitFor(() => started.length > mark, DOWNLOAD_TIMEOUT_MS, 'no download started');
    await sleep(SETTLE_MS);
    const mine = started.slice(mark);
    attribute(mine);
    if (mine.length !== 1) {
      throw new Error(
        `${mine.length} downloads started, expected 1: ${mine.map((d) => d.name).join(', ')}`
      );
    }
    const { guid, name } = mine[0];
    await waitFor(() => ended.has(guid), DOWNLOAD_TIMEOUT_MS, `${name} did not finish`);
    if (ended.get(guid) !== 'completed') throw new Error(`${name} was ${ended.get(guid)}`);
    if (!expectedName.test(name)) {
      throw new Error(`unexpected file ${name} (wanted a name matching ${expectedName})`);
    }
    const buf = await readFile(join(downloadDir, guid));
    const detail = await check(buf, name);
    console.log(`  ✓ ${label.padEnd(8)} ${name}  ${buf.length} bytes  ${detail}`);
  } catch (err) {
    failures.push(`${label}: ${err.message}`);
    console.log(`  ✗ ${label.padEnd(8)} ${err.message}`);
  }
}

const click = (selector) => () => page.click(selector);

try {
  // Downloads are saved under their GUIDs, so the WAV cannot collide with one,
  // and it is removed with the directory.
  const fakeMicPath = join(downloadDir, 'fake-mic.wav');
  await writeFile(fakeMicPath, fakeMicWav());
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    protocolTimeout: 120000,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${fakeMicPath}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const cdp = await browser.target().createCDPSession();
  cdp.on('Browser.downloadWillBegin', (e) =>
    started.push({ guid: e.guid, name: e.suggestedFilename })
  );
  cdp.on('Browser.downloadProgress', (e) => {
    if (e.state === 'completed' || e.state === 'canceled') ended.set(e.guid, e.state);
  });
  await cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: downloadDir,
    eventsEnabled: true,
  });

  page = await browser.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: 1280, height: 800 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return req.continue();
    if (new URL(url).origin !== appOrigin) {
      blockedOrigins.add(new URL(url).origin);
      return req.abort('blockedbyclient');
    }
    if (accessHeaders) return req.continue({ headers: { ...req.headers(), ...accessHeaders } });
    return req.continue();
  });
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('button[data-i18n="saveSvg"]', { timeout: 30000 });
  } catch (err) {
    const away = [...blockedOrigins].join(', ');
    throw new Error(
      `the app did not load from ${appOrigin}: ${err.message}` +
        (away
          ? ` (requests to ${away} were blocked — a redirect to Cloudflare Access means the service token was not accepted)`
          : '')
    );
  }
  console.log(`Driving ${appOrigin}${accessHeaders ? ' with an Access service token' : ''}`);

  // Draw from the fake microphone, recording video over the second half of
  // RECORD_MS; the drawing goes on until the video has been checked.
  await page.click('#mic-record-btn');
  await sleep(RECORD_MS / 2);
  await page.click('#video-record-btn');
  await sleep(RECORD_MS / 2);
  await expectExport('video', click('#video-record-btn'), EXPORT_NAMES.video, checkVideo);
  await page.click('#mic-record-btn');

  const elapsed = await page.$eval('#time-display', (el) => el.textContent.trim());
  if (elapsed === '0.0s') {
    failures.push('drawing: the timer never moved — the fake microphone did not start');
  }

  const exports = [
    ['SVG', 'saveSvg', EXPORT_NAMES.svg, checkSvg],
    ['plates', 'savePlates', EXPORT_NAMES.plates, checkPlates],
    ['PNG', 'savePng', EXPORT_NAMES.png, checkPng],
    ['preset', 'savePreset', EXPORT_NAMES.preset, checkPreset],
    ['recipe', 'saveRecipe', EXPORT_NAMES.recipe, checkRecipe],
  ];
  for (const [label, key, expectedName, check] of exports) {
    await expectExport(label, click(`button[data-i18n="${key}"]`), expectedName, check);
  }
  console.log(`  drew for ${elapsed}`);
} catch (err) {
  failures.push(err.message);
} finally {
  try {
    await browser?.close();
  } catch (err) {
    failures.push(`Chrome did not close: ${err.message}`);
  }
  if (KEEP_DOWNLOADS) {
    console.log(`Downloads kept in ${downloadDir}`);
  } else {
    try {
      await rm(downloadDir, { recursive: true, force: true });
    } catch (err) {
      failures.push(`${downloadDir} was not removed: ${err.message}`);
    }
  }
}

// A download that started too late to be counted against any export.
for (const { guid, name } of started) {
  if (!attributed.has(guid)) failures.push(`stray download: ${name} started late`);
}
for (const message of dialogs) failures.push(`unexpected dialog: ${message}`);
for (const message of pageErrors) failures.push(`uncaught page error: ${message}`);

if (failures.length > 0) {
  console.log(`\n[export] ✗ ${failures.length} problem(s):`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('\n[export] ✓ every export saved and well-formed');
