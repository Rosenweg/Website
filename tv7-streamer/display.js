/**
 * Display-Kanal "Rosenweg Info" (29.11.2026): zeigt https://display.rosenweg4303.ch/
 * als TV-Sender. Xvfb (virtueller Bildschirm) + Chromium im Kiosk + ffmpeg (x11grab
 * -> H.264/MPEG-TS, stumme Tonspur, damit Player nicht haengen bleiben).
 *
 * Laeuft nur bei Zuschauern: der erste Client startet alles (5-10 s bis zum ersten
 * Bild), nach dem letzten Client wird nach DISPLAY_NACHLAUF_MS gestoppt. Alle
 * Clients teilen sich einen ffmpeg (Fanout).
 *
 * Umgebung (/etc/default/tv7-streamer, alle optional):
 *   DISPLAY_KANAL_URL   Seite (Standard https://display.rosenweg4303.ch/)
 *   DISPLAY_EDGE_IP     display.rosenweg4303.ch gibt es nur im internen DNS; CT 250
 *                       fragt oeffentliche Resolver, darum loest Chromium den Host
 *                       auf den Edge auf (Standard 100.64.2.40, leer = normales DNS)
 *   DISPLAY_FPS         Bilder pro Sekunde (Standard 10)
 *   DISPLAY_GROESSE     Aufloesung (Standard 1920x1080)
 *   DISPLAY_PROFIL      Chromium-Profil (Standard /var/lib/tv7-streamer/display-profil)
 *   DISPLAY_TZ          Zeitzone der Uhr auf der Seite (Standard Europe/Zurich; der CT laeuft in UTC)
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');

const URL_SEITE = process.env.DISPLAY_KANAL_URL || 'https://display.rosenweg4303.ch/';
const EDGE_IP = process.env.DISPLAY_EDGE_IP ?? '100.64.2.40';
const FPS = Math.max(1, Math.min(30, parseInt(process.env.DISPLAY_FPS || '10', 10) || 10));
const GROESSE = /^\d{3,4}x\d{3,4}$/.test(process.env.DISPLAY_GROESSE || '') ? process.env.DISPLAY_GROESSE : '1920x1080';
const PROFIL = process.env.DISPLAY_PROFIL || '/var/lib/tv7-streamer/display-profil';
const ANZEIGE = ':' + (process.env.DISPLAY_NUMMER || '99');
const ZEITZONE = process.env.DISPLAY_TZ || 'Europe/Zurich';
const NACHLAUF_MS = 15000;
const STILL_MS = 15000;          // so lange ohne Ausgabe -> ffmpeg neu
const CHROMIUM_VORLAUF_MS = 4000; // Seite laden lassen, bevor die Aufnahme beginnt

function chromiumPfad() {
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser']) if (fs.existsSync(p)) return p;
  return 'chromium';
}

function hostVon(u) { try { return new URL(u).hostname; } catch { return ''; } }

function chromiumArgs() {
  const [w, h] = GROESSE.split('x');
  const a = [
    // Kein Sandbox: unprivilegierter CT 250 ohne nesting (keine User-Namespaces);
    // Chromium zeigt nur die eigene Display-Seite.
    '--no-sandbox', '--kiosk', `--app=${URL_SEITE}`,
    `--window-position=0,0`, `--window-size=${w},${h}`, '--force-device-scale-factor=1',
    `--user-data-dir=${PROFIL}`, '--no-first-run', '--no-default-browser-check',
    '--noerrdialogs', '--disable-infobars', '--disable-translate', '--disable-features=Translate,MediaRouter',
    '--disable-session-crashed-bubble', '--hide-scrollbars', '--password-store=basic',
    '--disable-gpu', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
    '--lang=de-CH',
  ];
  const host = hostVon(URL_SEITE);
  if (EDGE_IP && host) a.push(`--host-resolver-rules=MAP ${host} ${EDGE_IP}`);
  return a;
}

function ffmpegArgs() {
  return [
    '-hide_banner', '-loglevel', 'warning',
    '-f', 'x11grab', '-draw_mouse', '0', '-framerate', String(FPS), '-video_size', GROESSE, '-i', ANZEIGE,
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
    '-profile:v', 'high', '-level', '4.0',
    // Schluesselbild alle 2 s: Player steigen schnell ein
    '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0',
    '-b:v', '2500k', '-maxrate', '3000k', '-bufsize', '6000k',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'mpegts',
    '-mpegts_flags', '+pat_pmt_at_frames+resend_headers+initial_discontinuity',
    '-pat_period', '0.1', '-flush_packets', '1',
    'pipe:1',
  ];
}

function erstelle({ log }) {
  const clients = new Set();
  let xvfb = null, chromium = null, ffmpeg = null;
  let laeuft = false, letzteAusgabe = 0, letzterClient = 0, startZeit = 0;

  // TZ: der CT laeuft in UTC; die Display-Seite zeigt die Uhrzeit des Browsers.
  const env = () => ({ ...process.env, DISPLAY: ANZEIGE, HOME: PROFIL, LANG: 'de_CH.UTF-8', TZ: ZEITZONE });

  function starteXvfb() {
    xvfb = spawn('Xvfb', [ANZEIGE, '-screen', '0', `${GROESSE}x24`, '-nolisten', 'tcp', '-ac'], { stdio: ['ignore', 'ignore', 'pipe'] });
    xvfb.stderr.on('data', d => { const t = d.toString(); if (!/^\s*$/.test(t)) log('[display] Xvfb:', t.slice(0, 200).trim()); });
    xvfb.on('exit', c => { log('[display] Xvfb exit', c); xvfb = null; if (laeuft) neuStarten('Xvfb beendet'); });
  }

  function starteChromium() {
    try { fs.mkdirSync(PROFIL, { recursive: true }); } catch {}
    // Absturz-Merker entfernen, sonst zeigt Chromium "Wiederherstellen?"
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) { try { fs.unlinkSync(`${PROFIL}/${f}`); } catch {} }
    chromium = spawn(chromiumPfad(), chromiumArgs(), { env: env(), stdio: ['ignore', 'ignore', 'pipe'] });
    chromium.stderr.on('data', d => {
      const t = d.toString();
      if (/ERROR|FATAL/.test(t) && !/dbus|gcm|ssl_client_socket|Fontconfig/i.test(t)) log('[display] chromium:', t.slice(0, 200).trim());
    });
    chromium.on('exit', c => {
      log('[display] chromium exit', c); chromium = null;
      if (laeuft) setTimeout(() => { if (laeuft && !chromium) starteChromium(); }, 2000);
    });
  }

  function starteFfmpeg() {
    ffmpeg = spawn('ffmpeg', ffmpegArgs(), { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    letzteAusgabe = Date.now();
    ffmpeg.stderr.on('data', d => log('[display] ffmpeg:', d.toString().slice(0, 200).trim()));
    ffmpeg.stdout.on('data', chunk => {
      letzteAusgabe = Date.now();
      for (const c of clients) { try { c.write(chunk); } catch {} }
    });
    ffmpeg.on('exit', c => {
      log('[display] ffmpeg exit', c); ffmpeg = null;
      if (laeuft) setTimeout(() => { if (laeuft && !ffmpeg && xvfb) starteFfmpeg(); }, 1500);
    });
  }

  function start() {
    if (laeuft) return;
    laeuft = true; startZeit = Date.now();
    log('[display] start', URL_SEITE, GROESSE, FPS + ' fps');
    starteXvfb();
    setTimeout(() => { if (laeuft) starteChromium(); }, 800);
    setTimeout(() => { if (laeuft && !ffmpeg) starteFfmpeg(); }, 800 + CHROMIUM_VORLAUF_MS);
  }

  function stop(grund) {
    if (!laeuft) return;
    laeuft = false;
    log('[display] stop:', grund);
    for (const p of [ffmpeg, chromium, xvfb]) { try { p && p.kill('SIGTERM'); } catch {} }
    const alt = [ffmpeg, chromium, xvfb];
    setTimeout(() => { for (const p of alt) { try { p && p.exitCode === null && p.kill('SIGKILL'); } catch {} } }, 5000);
    ffmpeg = chromium = xvfb = null;
  }

  function neuStarten(grund) {
    if (!laeuft) return;
    stop(grund);
    setTimeout(() => { if (clients.size) start(); }, 2000);
  }

  // Waechter: haengt ffmpeg (kein Ausgang), neu; keine Zuschauer, stoppen.
  setInterval(() => {
    if (!laeuft) return;
    if (clients.size === 0 && Date.now() - letzterClient > NACHLAUF_MS) return stop('keine Zuschauer');
    if (ffmpeg && clients.size && Date.now() - letzteAusgabe > STILL_MS && Date.now() - startZeit > 20000) {
      log('[display] keine Ausgabe seit', Math.round((Date.now() - letzteAusgabe) / 1000), 's — ffmpeg neu');
      try { ffmpeg.kill('SIGKILL'); } catch {}
    }
  }, 5000).unref();

  function anhaengen(res) {
    res.writeHead(200, {
      'Content-Type': 'video/MP2T',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Connection': 'close',
    });
    clients.add(res);
    letzterClient = Date.now();
    log('[display] client connect, total=' + clients.size);
    start();
    res.on('close', () => {
      clients.delete(res);
      letzterClient = Date.now();
      log('[display] client disconnect, remaining=' + clients.size);
    });
  }

  function zustand() {
    return { laeuft, zuschauer: clients.size, xvfb: !!xvfb, chromium: !!chromium, ffmpeg: !!ffmpeg, url: URL_SEITE, groesse: GROESSE, fps: FPS };
  }

  return { anhaengen, zustand, stop };
}

// Sender-ID im Web-Player und in der App (/stream/<id>?token=); gleich wie
// TV_DISPLAY_KANAL_STREAM_ID in api/server.js.
const DISPLAY_STREAM_ID = 'a11e0000-0000-4000-8000-000000000001';

module.exports = { erstelle, chromiumArgs, ffmpegArgs, DISPLAY_STREAM_ID };
