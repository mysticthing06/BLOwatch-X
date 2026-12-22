const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const PORT = Number(process.env.BLOWATCH_PORT || 4747);
const DEFAULT_REC_DIR = process.env.BLOWATCH_REC_DIR || path.join(process.cwd(), 'recordings');
const activeProcesses = new Map(); // camId -> { proc, outputFile, startedAt }
const activeStreamProcs = new Map(); // camId -> ChildProcess (ensures only 1 RTSP session per camera!)
const cameraStatus = new Map();    // camId -> { state: 'connecting'|'live'|'error', error: '', updatedAt }

function getStateFilePath() {
  const dataDir = process.env.BLOWATCH_DATA_DIR || path.join(process.cwd(), 'data');
  ensureDir(dataDir);
  return path.join(dataDir, 'blowatch-data.json');
}
let lastStreamError = '';
let cleanupTimer = null;
let configuredCleanup = { dir: DEFAULT_REC_DIR, retentionDays: 30 };

// Convert raw FFmpeg stderr lines into friendly Turkish explanations
function humanizeFfmpegError(msg) {
  const lower = String(msg || '').toLowerCase();
  if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('auth')) {
    return 'Şifre veya kullanıcı adı hatalı (401)';
  }
  if (lower.includes('404') || lower.includes('not found') || lower.includes('stream not found')) {
    return 'Akış yolu bulunamadı (ör. /stream1 kontrol edin)';
  }
  if (lower.includes('connection refused')) {
    return 'Kamera bağlantıyı reddetti (port veya RTSP kapalı olabilir)';
  }
  if (lower.includes('timed out') || lower.includes('no route') || lower.includes('network is unreachable')) {
    return 'Kameraya ulaşılamadı (IP adresi veya Wi-Fi kontrol edin)';
  }
  if (lower.includes('invalid data')) {
    return 'Akış biçimi okunamadı (codec/URL kontrol edin)';
  }
  return msg.slice(0, 140);
}

// Find ffmpeg.exe on PATH OR common Windows WinGet install locations
function findFfmpegPath() {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return 'ffmpeg';
  } catch (e) {}

  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    const pkgDir = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(pkgDir)) {
      try {
        for (const entry of fs.readdirSync(pkgDir)) {
          if (entry.toLowerCase().includes('ffmpeg')) {
            const found = walkForExe(path.join(pkgDir, entry), 'ffmpeg.exe', 3);
            if (found) return found;
          }
        }
      } catch (e) {}
    }
  }
  return null;
}

function walkForExe(dir, targetName, depth) {
  if (depth < 0 || !fs.existsSync(dir)) return null;
  try {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isFile() && item.name.toLowerCase() === targetName) return full;
      if (item.isDirectory()) {
        const res = walkForExe(full, targetName, depth - 1);
        if (res) return res;
      }
    }
  } catch (e) {}
  return null;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeName(name) {
  return String(name || 'kamera').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'kamera';
}

function resolutionToScale(res) {
  return { '720p': '1280:720', '1080p': '1920:1080', '2K': '2560:1440', '4K': '3840:2160' }[res] || null;
}

// Auto-cleanup old recordings beyond retentionDays
function cleanupOldFiles(dir, retentionDays) {
  const targetDir = dir && String(dir).trim() ? String(dir).trim() : DEFAULT_REC_DIR;
  const days = Math.max(1, Number(retentionDays) || 30);
  if (!fs.existsSync(targetDir)) return { deletedCount: 0, freedBytes: 0, targetDir };

  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const allowedExt = new Set(['.mp4', '.webm', '.mkv', '.png', '.jpg', '.jpeg']);
  let deletedCount = 0;
  let freedBytes = 0;

  try {
    for (const item of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (!item.isFile()) continue;
      const ext = path.extname(item.name).toLowerCase();
      if (!allowedExt.has(ext)) continue;
      const full = path.join(targetDir, item.name);
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoff) {
        freedBytes += stat.size;
        fs.unlinkSync(full);
        deletedCount++;
      }
    }
  } catch (e) {
    console.warn('[BLOwatch Cleanup]', e.message);
  }
  return { deletedCount, freedBytes, targetDir, retentionDays: days };
}

function openFolderNative(dir) {
  const targetDir = dir && String(dir).trim() ? String(dir).trim() : DEFAULT_REC_DIR;
  ensureDir(targetDir);
  if (process.platform === 'win32') {
    spawn('explorer.exe', [targetDir], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [targetDir], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [targetDir], { detached: true, stdio: 'ignore' }).unref();
  }
  return targetDir;
}

// Health check
app.get('/api/health', (req, res) => {
  const ffmpegBin = findFfmpegPath();
  const statuses = {};
  cameraStatus.forEach((v, k) => { statuses[k] = v; });
  res.json({
    ok: true,
    app: 'BLOwatch Bridge',
    version: '1.1.0',
    port: Number(process.env.BLOWATCH_PORT || PORT),
    ffmpegAvailable: !!ffmpegBin,
    ffmpegPath: ffmpegBin || null,
    defaultRecordDir: process.env.BLOWATCH_REC_DIR || DEFAULT_REC_DIR,
    activeRecordings: Array.from(activeProcesses.keys()),
    cameraStatus: statuses,
    lastStreamError: lastStreamError || null,
  });
});

// Per-camera live status & Turkish error message
app.get('/api/camera-status', (req, res) => {
  const id = req.query.id ? String(req.query.id) : null;
  if (id) {
    return res.json(cameraStatus.get(id) || { state: 'connecting', error: '', updatedAt: Date.now() });
  }
  const all = {};
  cameraStatus.forEach((v, k) => { all[k] = v; });
  res.json(all);
});


// Persistent state storage (survives portable .exe restarts & updates!)
app.get('/api/state', (req, res) => {
  try {
    const file = getStateFilePath();
    if (!fs.existsSync(file)) return res.json({ ok: true, data: null });
    const raw = fs.readFileSync(file, 'utf-8');
    res.json({ ok: true, data: JSON.parse(raw) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/state', (req, res) => {
  try {
    const file = getStateFilePath();
    fs.writeFileSync(file, JSON.stringify(req.body || {}, null, 2), 'utf-8');
    res.json({ ok: true, path: file });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});


// Real ONVIF PTZ Control (zero extra npm dependencies!)
// TP-Link Tapo uses port 2020; Hikvision/Dahua/Generic often use 80, 8000, or 8899.
const crypto = require('crypto');
const http = require('http');

function sendOnvifSoap(host, port, servicePath, user, pass, soapBody) {
  return new Promise((resolve, reject) => {
    const nonceRaw = crypto.randomBytes(16);
    const created = new Date().toISOString();
    const digest = crypto.createHash('sha1')
      .update(Buffer.concat([nonceRaw, Buffer.from(created, 'utf8'), Buffer.from(pass || '', 'utf8')]))
      .digest('base64');
    const nonceB64 = nonceRaw.toString('base64');

    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Header>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
      <wsse:UsernameToken>
        <wsse:Username>${user || ''}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password>
        <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceB64}</wsse:Nonce>
        <wsu:Created xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</wsu:Created>
      </wsse:UsernameToken>
    </wsse:Security>
  </s:Header>
  <s:Body>${soapBody}</s:Body>
</s:Envelope>`;

    const req = http.request({
      hostname: host,
      port: Number(port) || 2020,
      path: servicePath,
      method: 'POST',
      timeout: 3500,
      headers: {
        'Content-Type': 'application/soap+xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(envelope),
      },
    }, (resp) => {
      let data = '';
      resp.on('data', (c) => { data += c; });
      resp.on('end', () => resolve({ status: resp.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('ONVIF zaman aşımı')); });
    req.write(envelope);
    req.end();
  });
}

app.post('/api/ptz', async (req, res) => {
  const { ip, onvifPort, user, pass, pan = 0, tilt = 0, zoom = 0, action = 'move', brand = '' } = req.body || {};
  if (!ip) return res.status(400).json({ ok: false, error: 'Kamera IP adresi gerekli' });

  const bLower = String(brand).toLowerCase();
  const preferred = [];
  if (onvifPort && Number(onvifPort) > 0) preferred.push(Number(onvifPort));
  if (bLower.includes('tapo')) preferred.push(2020);
  else if (bLower.includes('xiaomi') || bLower.includes('yi') || bLower.includes('aqara')) preferred.push(8899, 8000, 80, 5000);
  else if (bLower.includes('reolink')) preferred.push(8000, 80);
  else if (bLower.includes('hikvision') || bLower.includes('dahua')) preferred.push(80, 8000);
  else preferred.push(80, 2020, 8000, 8899, 5000);

  // Deduplicate candidate ports
  const portCandidates = Array.from(new Set([...preferred, 2020, 8000, 8899, 80]));

  let activePort = null;
  let ptzPath = '/onvif/ptz_service';
  let profileToken = 'profile_1';
  let lastErr = '';

  // Probe candidate ONVIF ports cleanly for Tapo, Xiaomi, Reolink, Hikvision, Dahua, Generic
  for (const p of portCandidates) {
    try {
      const capRes = await sendOnvifSoap(
        ip, p, '/onvif/device_service', user, pass,
        '<GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>All</Category></GetCapabilities>'
      );
      if (capRes.status < 500 && capRes.body && (capRes.body.includes('Envelope') || capRes.body.includes('Capabilities'))) {
        activePort = p;
        const ptzMatch = capRes.body.match(/<[^>]*PTZ[^>]*>\s*<[^>]*XAddr[^>]*>([^<]+)<\/[^>]*XAddr>/i);
        if (ptzMatch && ptzMatch[1]) {
          try { ptzPath = new URL(ptzMatch[1]).pathname || ptzPath; } catch (e) {}
        }
        break;
      }
    } catch (e) {
      lastErr = e.message;
    }
  }

  if (!activePort) {
    activePort = portCandidates[0];
  }

  try {
    try {
      const profRes = await sendOnvifSoap(
        ip, activePort, '/onvif/media_service', user, pass,
        '<GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>'
      );
      const m = profRes.body.match(/Profiles[^>]*token="([^"]+)"/i);
      if (m && m[1]) profileToken = m[1];
    } catch (e) {}

    if (action === 'stop') {
      await sendOnvifSoap(
        ip, activePort, ptzPath, user, pass,
        `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${profileToken}</ProfileToken><PanTilt>true</PanTilt><Zoom>true</Zoom></Stop>`
      );
      return res.json({ ok: true, profileToken, port: activePort });
    }

    const moveBody = `<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${profileToken}</ProfileToken>
      <Velocity>
        <PanTilt x="${Number(pan)}" y="${Number(tilt)}" xmlns="http://www.onvif.org/ver10/schema"/>
        <Zoom x="${Number(zoom)}" xmlns="http://www.onvif.org/ver10/schema"/>
      </Velocity>
    </ContinuousMove>`;

    const moveRes = await sendOnvifSoap(ip, activePort, ptzPath, user, pass, moveBody);
    if (moveRes.status >= 400) {
      return res.status(moveRes.status).json({
        ok: false,
        error: `Kamera ONVIF PTZ isteğini reddetti (port ${activePort}, HTTP ${moveRes.status}). Kamerada ONVIF/RTSP açık mı ve şifre doğru mu kontrol edin.`,
      });
    }

    setTimeout(() => {
      sendOnvifSoap(
        ip, activePort, ptzPath, user, pass,
        `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${profileToken}</ProfileToken><PanTilt>true</PanTilt><Zoom>true</Zoom></Stop>`
      ).catch(() => {});
    }, 450);

    res.json({ ok: true, profileToken, port: activePort });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: `ONVIF PTZ bağlantısı kurulamadı (denenen portlar: ${portCandidates.join(', ')}). ${lastErr || err.message}`,
    });
  }
});


// Launch native hardware-accelerated player (MPC-HC64 / VLC / FFplay) for ZERO-STUTTER viewing!
app.post('/api/open-native', (req, res) => {
  const { rtspUrl, title } = req.body || {};
  if (!rtspUrl) return res.status(400).json({ ok: false, error: 'Akış adresi gerekli' });

  const candidates = process.platform === 'win32'
    ? [
        { bin: 'C:\\Program Files (x86)\\K-Lite Codec Pack\\MPC-HC64\\mpc-hc64.exe', args: [rtspUrl] },
        { bin: 'C:\\Program Files\\MPC-HC\\mpc-hc64.exe', args: [rtspUrl] },
        { bin: 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe', args: [rtspUrl] },
      ]
    : process.platform === 'darwin'
      ? [{ bin: '/Applications/VLC.app/Contents/MacOS/VLC', args: [rtspUrl] }]
      : [{ bin: 'vlc', args: [rtspUrl] }];

  for (const c of candidates) {
    if (fs.existsSync(c.bin)) {
      spawn(c.bin, c.args, { detached: true, stdio: 'ignore' }).unref();
      return res.json({ ok: true, player: path.basename(c.bin) });
    }
  }

  // Fallback: ffplay (installed automatically alongside FFmpeg!)
  const ff = findFfmpegPath();
  if (ff) {
    const ffplay = ff === 'ffmpeg' ? 'ffplay' : path.join(path.dirname(ff), process.platform === 'win32' ? 'ffplay.exe' : 'ffplay');
    try {
      spawn(ffplay, ['-rtsp_transport', 'tcp', '-window_title', title || 'BLOwatch', rtspUrl], { detached: true, stdio: 'ignore' }).unref();
      return res.json({ ok: true, player: 'ffplay' });
    } catch (e) {}
  }

  res.status(404).json({ ok: false, error: 'MPC-HC64, VLC veya ffplay bulunamadı' });
});

// Open recording folder in OS file explorer
app.post('/api/open-folder', (req, res) => {
  try {
    const dir = (req.body && req.body.folderPath) || configuredCleanup.dir || process.env.BLOWATCH_REC_DIR || DEFAULT_REC_DIR;
    const opened = openFolderNative(dir);
    res.json({ ok: true, folderPath: opened });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Run manual cleanup & update retention schedule settings
app.post('/api/cleanup', (req, res) => {
  const dir = (req.body && req.body.folderPath) || configuredCleanup.dir || process.env.BLOWATCH_REC_DIR || DEFAULT_REC_DIR;
  const retentionDays = Number((req.body && req.body.retentionDays) || configuredCleanup.retentionDays || 30);
  configuredCleanup = { dir, retentionDays };
  const result = cleanupOldFiles(dir, retentionDays);
  res.json({ ok: true, ...result });
});


// LOSSLESS, SMOOTH H.264 LIVE STREAM (-c:v copy -> fragmented MP4)
// Uses ~20-35 MB RAM and ~1% CPU instead of 680 MB MJPEG re-encoding!
app.get('/api/live-mp4', (req, res) => {
  const ffmpegBin = findFfmpegPath();
  const camId = String(req.query.id || req.query.url || 'unknown');
  const rtspUrl = String(req.query.url || '').trim();

  if (!rtspUrl || !/^rtsp:\/\//i.test(rtspUrl)) {
    cameraStatus.set(camId, { state: 'error', error: 'Geçerli bir rtsp:// adresi değil', updatedAt: Date.now() });
    return res.status(400).send('Geçerli bir rtsp:// adresi gerekli');
  }
  if (!ffmpegBin) {
    cameraStatus.set(camId, { state: 'error', error: 'FFmpeg kurulu değil', updatedAt: Date.now() });
    return res.status(503).send('FFmpeg kurulu değil');
  }

  if (activeStreamProcs.has(camId)) {
    try { activeStreamProcs.get(camId).kill('SIGKILL'); } catch (e) {}
    activeStreamProcs.delete(camId);
  }
  cameraStatus.set(camId, { state: 'connecting', error: '', updatedAt: Date.now() });

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'close',
  });

  // Proper monotonic timestamps for smooth Chromium <video> fMP4 playback!
  // (+nobuffer was causing PTS jitter & stutter inside Electron's decoder)
  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-rtsp_transport', 'tcp',
    '-rtsp_flags', 'prefer_tcp',
    '-reorder_queue_size', '500',
    '-max_delay', '500000',
    '-fflags', '+genpts+discardcorrupt',
    '-use_wallclock_as_timestamps', '1',
    '-i', rtspUrl,
    '-c:v', 'copy',
    '-an',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-flush_packets', '1',
    '-f', 'mp4',
    'pipe:1',
  ];

  const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  activeStreamProcs.set(camId, proc);
  let gotData = false;

  proc.stdout.on('data', (chunk) => {
    if (!gotData) {
      gotData = true;
      cameraStatus.set(camId, { state: 'live', error: '', updatedAt: Date.now() });
    }
    try { res.write(chunk); } catch (e) { cleanup(); }
  });

  proc.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) {
      const friendly = humanizeFfmpegError(msg);
      lastStreamError = friendly;
      if (!gotData) {
        cameraStatus.set(camId, { state: 'error', error: friendly, updatedAt: Date.now() });
      }
      console.warn('[FFmpeg MP4]', msg);
    }
  });

  const cleanup = () => {
    if (activeStreamProcs.get(camId) === proc) activeStreamProcs.delete(camId);
    try { proc.kill('SIGKILL'); } catch (e) {}
  };
  req.on('close', cleanup);
  proc.on('error', (err) => {
    const friendly = humanizeFfmpegError(err.message);
    lastStreamError = friendly;
    cameraStatus.set(camId, { state: 'error', error: friendly, updatedAt: Date.now() });
    cleanup();
  });
  proc.on('close', () => {
    if (!gotData) {
      const prev = cameraStatus.get(camId);
      if (!prev || prev.state !== 'error') {
        cameraStatus.set(camId, { state: 'error', error: 'Kamera akışı kapandı', updatedAt: Date.now() });
      }
    }
    try { res.end(); } catch (e) {}
  });
});

// LIVE HTTP/MJPEG Stream (used for Phone IP Webcam or MJPEG fallback)
app.get('/api/stream', (req, res) => {
  const ffmpegBin = findFfmpegPath();
  const camId = String(req.query.id || req.query.url || 'unknown');
  const rtspUrl = String(req.query.url || '').trim();
  const fps = Math.max(5, Math.min(30, Number(req.query.fps) || 15));
  const width = Math.max(480, Math.min(3840, Number(req.query.width) || 1280));

  if (!rtspUrl || !/^(rtsp|http|https):\/\//i.test(rtspUrl)) {
    cameraStatus.set(camId, { state: 'error', error: 'Geçerli bir rtsp:// veya http:// adresi değil', updatedAt: Date.now() });
    return res.status(400).send('Geçerli bir rtsp:// veya http:// adresi gerekli');
  }
  if (!ffmpegBin) {
    cameraStatus.set(camId, { state: 'error', error: 'FFmpeg kurulu değil', updatedAt: Date.now() });
    return res.status(503).send('FFmpeg kurulu değil');
  }

  // Kill any lingering previous stream for this camera so Tapo/Xiaomi RTSP limits never lock up
  if (activeStreamProcs.has(camId)) {
    try { activeStreamProcs.get(camId).kill('SIGKILL'); } catch (e) {}
    activeStreamProcs.delete(camId);
  }
  cameraStatus.set(camId, { state: 'connecting', error: '', updatedAt: Date.now() });

  const boundary = 'blowatchframe';
  res.writeHead(200, {
    'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'close',
  });

  const isRtsp = /^rtsp:\/\//i.test(rtspUrl);
  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    ...(isRtsp ? ['-rtsp_transport', 'tcp'] : []),
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-analyzeduration', '1500000',
    '-probesize', '1500000',
    '-i', rtspUrl,
    '-vf', `scale=${width}:-2,format=yuvj420p`,
    '-r', String(fps),
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-q:v', width >= 2560 ? '6' : '4',
    '-threads', '0',
    '-flush_packets', '1',
    '-strict', '-2',
    'pipe:1',
  ];

  const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  activeStreamProcs.set(camId, proc);
  let buffer = Buffer.alloc(0);
  let gotFrame = false;
  const SOI = Buffer.from([0xff, 0xd8]);
  const EOI = Buffer.from([0xff, 0xd9]);

  proc.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const start = buffer.indexOf(SOI);
      if (start === -1) {
        if (buffer.length > 1024 * 1024) buffer = Buffer.alloc(0);
        break;
      }
      const end = buffer.indexOf(EOI, start + 2);
      if (end === -1) break;
      const jpeg = buffer.subarray(start, end + 2);
      buffer = buffer.subarray(end + 2);
      if (!gotFrame) {
        gotFrame = true;
        cameraStatus.set(camId, { state: 'live', error: '', updatedAt: Date.now() });
      }
      try {
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
        res.write(jpeg);
        res.write('\r\n');
      } catch (e) {
        cleanup();
        break;
      }
    }
  });

  proc.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) {
      const friendly = humanizeFfmpegError(msg);
      lastStreamError = friendly;
      if (!gotFrame) {
        cameraStatus.set(camId, { state: 'error', error: friendly, updatedAt: Date.now() });
      }
      console.warn('[FFmpeg]', msg);
    }
  });

  const cleanup = () => {
    if (activeStreamProcs.get(camId) === proc) activeStreamProcs.delete(camId);
    try { proc.kill('SIGKILL'); } catch (e) {}
  };
  req.on('close', cleanup);
  proc.on('error', (err) => {
    const friendly = humanizeFfmpegError(err.message);
    lastStreamError = friendly;
    cameraStatus.set(camId, { state: 'error', error: friendly, updatedAt: Date.now() });
    cleanup();
  });
  proc.on('close', () => {
    if (!gotFrame) {
      const prev = cameraStatus.get(camId);
      if (!prev || prev.state !== 'error') {
        cameraStatus.set(camId, { state: 'error', error: 'Kamera akışı kapandı', updatedAt: Date.now() });
      }
    }
    try { res.end(); } catch (e) {}
  });
});

// Single JPEG Snapshot from live RTSP camera
app.get('/api/snapshot', (req, res) => {
  const ffmpegBin = findFfmpegPath();
  const rtspUrl = String(req.query.url || '').trim();
  if (!rtspUrl || !/^rtsp:\/\//i.test(rtspUrl)) {
    return res.status(400).send('Geçerli bir rtsp:// adresi gerekli');
  }
  if (!ffmpegBin) {
    return res.status(503).send('FFmpeg kurulu değil');
  }

  const proc = spawn(ffmpegBin, [
    '-hide_banner',
    '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-i', rtspUrl,
    '-vf', 'format=yuvj420p',
    '-frames:v', '1',
    '-q:v', '2',
    '-strict', '-2',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  res.setHeader('Content-Type', 'image/jpeg');
  proc.stdout.pipe(res);
  proc.on('error', () => {
    if (!res.headersSent) res.status(500).end();
  });
});

// Start real RTSP -> MP4 recording via FFmpeg (supports Segmented Recording!)
app.post('/api/record/start', (req, res) => {
  const ffmpegBin = findFfmpegPath();
  const { cameraId, cameraName, rtspUrl, resolution, fps, durationSec, outputDir, segmentMinutes } = req.body || {};
  if (!cameraId || !rtspUrl) {
    return res.status(400).json({ ok: false, error: 'cameraId ve rtspUrl zorunludur.' });
  }
  if (!ffmpegBin) {
    return res.status(503).json({ ok: false, error: 'FFmpeg kurulu değil. Kurulum: winget install Gyan.FFmpeg' });
  }
  if (activeProcesses.has(cameraId)) {
    return res.json({ ok: true, alreadyRunning: true, outputFile: activeProcesses.get(cameraId).outputFile });
  }

  const targetDir = outputDir && String(outputDir).trim() ? String(outputDir).trim() : (process.env.BLOWATCH_REC_DIR || DEFAULT_REC_DIR);
  ensureDir(targetDir);

  const segMin = Math.max(0, Number(segmentMinutes) || 0);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const prefix = safeName(cameraName);

  const args = ['-y', '-rtsp_transport', 'tcp', '-i', rtspUrl];
  const scale = resolutionToScale(resolution);
  if (scale) args.push('-vf', `scale=${scale}`);
  if (fps) args.push('-r', String(fps));
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k');
  if (durationSec && Number(durationSec) > 0) args.push('-t', String(Number(durationSec)));

  let outFile;
  if (segMin > 0) {
    outFile = path.join(targetDir, `${prefix}_%Y%m%d_%H%M%S.mp4`);
    args.push(
      '-f', 'segment',
      '-segment_time', String(segMin * 60),
      '-reset_timestamps', '1',
      '-strftime', '1',
      '-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof',
      outFile
    );
  } else {
    outFile = path.join(targetDir, `${prefix}_${stamp}.mp4`);
    // Crash-proof MP4: playable even if killed or power goes out mid-recording!
    args.push('-movflags', '+frag_keyframe+empty_moov+default_base_moof', outFile);
  }

  // Keep stdin open ('pipe') so sending 'q\n' gracefully closes MP4 header on Windows!
  const proc = spawn(ffmpegBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  activeProcesses.set(cameraId, { proc, outputFile: outFile, startedAt: Date.now(), segmented: segMin > 0 });

  proc.on('close', () => { activeProcesses.delete(cameraId); });
  proc.on('error', (err) => {
    console.error('FFmpeg hatası:', err.message);
    activeProcesses.delete(cameraId);
  });

  res.json({ ok: true, outputFile: outFile, segmented: segMin > 0 });
});

// Stop recording gracefully (Windows-safe: sends 'q\n' to FFmpeg stdin so MP4 moov header is ALWAYS written!)
app.post('/api/record/stop', (req, res) => {
  const { cameraId } = req.body || {};
  const entry = activeProcesses.get(cameraId);
  if (!entry) return res.json({ ok: true, stopped: false });
  const outputFile = entry.outputFile;
  const proc = entry.proc;
  activeProcesses.delete(cameraId);

  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write('q\n');
      proc.stdin.end();
    } else {
      proc.kill('SIGINT');
    }
  } catch (e) {
    try { proc.kill('SIGKILL'); } catch (e2) {}
  }

  // Safety fallback if FFmpeg doesn't exit cleanly within 4 seconds
  const forceTimer = setTimeout(() => {
    try {
      if (!proc.killed) proc.kill('SIGKILL');
    } catch (e) {}
  }, 4000);
  proc.once('close', () => clearTimeout(forceTimer));

  res.json({ ok: true, stopped: true, outputFile });
});

let serverInstance = null;
function startServer() {
  if (serverInstance) return serverInstance;
  const port = Number(process.env.BLOWATCH_PORT || PORT);
  const recDir = process.env.BLOWATCH_REC_DIR || DEFAULT_REC_DIR;
  configuredCleanup.dir = recDir;

  serverInstance = app.listen(port, '127.0.0.1', () => {
    const bin = findFfmpegPath();
    console.log(`[BLOwatch Bridge v1.1.0] http://127.0.0.1:${port} adresinde çalışıyor.`);
    console.log(`[BLOwatch Bridge] FFmpeg: ${bin || 'BULUNAMADI'}`);
    console.log(`[BLOwatch Bridge] Varsayılan kayıt klasörü: ${recDir}`);
  });
  serverInstance.on('error', (err) => {
    console.error('[BLOwatch Bridge] Sunucu hatası:', err.message);
  });

  // Periodic auto-cleanup every 6 hours
  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => {
      cleanupOldFiles(configuredCleanup.dir, configuredCleanup.retentionDays);
    }, 6 * 60 * 60 * 1000);
  }
  return serverInstance;
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer, openFolderNative, cleanupOldFiles };
