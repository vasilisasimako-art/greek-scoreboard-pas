const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');

function getLocalIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// ═══════════════════════════════════════════════
// State
// ═══════════════════════════════════════════════
const state = {
  competitionName: 'ΠΡΩΤΑΘΛΗΜΑ',
  homeTeam: { name: 'ΟΜΑΔΑ Α', logo: '', score: 0 },
  awayTeam: { name: 'ΟΜΑΔΑ Β', logo: '', score: 0 },
  scorers: [],
  sponsors: [],
  background: '',
  matchStatus: 'pre', // pre | live | halftime | finished
  lineup: {
    home: Array.from({ length: 11 }, () => ({ number: '', name: '' })),
    away: Array.from({ length: 11 }, () => ({ number: '', name: '' })),
    homeCoach: '',
    awayCoach: '',
    homeSubs: '',
    awaySubs: '',
    visible: false,
  },
};

// Timer managed separately for accuracy
const timer = {
  running: false,
  pausedElapsed: 0,    // seconds accumulated before pause
  runStartTime: null,  // Date.now() when last started
  stoppageTime: 0,
  half: 1,
};

let tickInterval = null;

function getElapsed() {
  if (!timer.running) return timer.pausedElapsed;
  return timer.pausedElapsed + (Date.now() - timer.runStartTime) / 1000;
}

function emitTimer() {
  io.emit('timerTick', {
    elapsed: getElapsed(),
    running: timer.running,
    stoppageTime: timer.stoppageTime,
    half: timer.half,
  });
}

function startTimerFn() {
  if (timer.running) return;
  timer.running = true;
  timer.runStartTime = Date.now();
  state.matchStatus = 'live';
  clearInterval(tickInterval);
  tickInterval = setInterval(emitTimer, 500);
  broadcast();
}

function pauseTimerFn() {
  if (!timer.running) return;
  timer.pausedElapsed = getElapsed();
  timer.running = false;
  timer.runStartTime = null;
  clearInterval(tickInterval);
  emitTimer();
  broadcast();
}

function resetTimerFn() {
  clearInterval(tickInterval);
  timer.running = false;
  timer.pausedElapsed = 0;
  timer.runStartTime = null;
  timer.stoppageTime = 0;
  emitTimer();
  broadcast();
}

function setTimerFn(seconds) {
  const wasRunning = timer.running;
  clearInterval(tickInterval);
  timer.running = false;
  timer.pausedElapsed = Math.max(0, seconds);
  timer.runStartTime = null;
  if (wasRunning) {
    timer.running = true;
    timer.runStartTime = Date.now();
    tickInterval = setInterval(emitTimer, 500);
  }
  emitTimer();
  broadcast();
}

function getFullState() {
  return {
    ...state,
    timer: {
      elapsed: getElapsed(),
      running: timer.running,
      stoppageTime: timer.stoppageTime,
      half: timer.half,
    },
  };
}

function broadcast() {
  io.emit('stateUpdate', getFullState());
  scheduleSave();
}

// ═══════════════════════════════════════════════
// Persistence
// ═══════════════════════════════════════════════
const STATE_FILE = path.join(__dirname, 'state.json');
let saveTimeout = null;

function scheduleSave() {
  clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    const data = {
      ...state,
      timerSnapshot: {
        pausedElapsed: getElapsed(),
        stoppageTime:  timer.stoppageTime,
        half:          timer.half,
      },
    };
    fs.writeFile(STATE_FILE, JSON.stringify(data, null, 2), err => {
      if (err) console.error('Save error:', err.message);
    });
  }, 500);
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (data.competitionName !== undefined) state.competitionName = data.competitionName;
    if (data.homeTeam)                      Object.assign(state.homeTeam, data.homeTeam);
    if (data.awayTeam)                      Object.assign(state.awayTeam, data.awayTeam);
    if (data.scorers)                       state.scorers    = data.scorers;
    if (data.sponsors)                      state.sponsors   = data.sponsors;
    if (data.background !== undefined)      state.background = data.background;
    if (data.matchStatus)                   state.matchStatus = data.matchStatus;
    if (data.lineup)                        Object.assign(state.lineup, { ...data.lineup, visible: false });
    if (data.timerSnapshot) {
      timer.pausedElapsed = data.timerSnapshot.pausedElapsed || 0;
      timer.stoppageTime  = data.timerSnapshot.stoppageTime  || 0;
      timer.half          = data.timerSnapshot.half          || 1;
    }
    console.log('✓ State restored from state.json');
  } catch (e) {
    console.error('Could not load state:', e.message);
  }
}

// Periodic save while timer is running (protection against crash)
setInterval(() => { if (timer.running) scheduleSave(); }, 30_000);

// ═══════════════════════════════════════════════
// File Uploads
// ═══════════════════════════════════════════════
const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

// ═══════════════════════════════════════════════
// Middleware
// ═══════════════════════════════════════════════
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ═══════════════════════════════════════════════
// API Routes
// ═══════════════════════════════════════════════

// Settings
app.post('/api/settings', (req, res) => {
  const { homeName, awayName, competitionName } = req.body;
  if (homeName !== undefined) state.homeTeam.name = homeName;
  if (awayName !== undefined) state.awayTeam.name = awayName;
  if (competitionName !== undefined) state.competitionName = competitionName;
  broadcast();
  res.json({ ok: true });
});

// Uploads
app.post('/api/upload/:target', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const filePath = '/uploads/' + req.file.filename;
  switch (req.params.target) {
    case 'home-logo':    state.homeTeam.logo = filePath; break;
    case 'away-logo':    state.awayTeam.logo = filePath; break;
    case 'background':   state.background = filePath;    break;
    case 'sponsor':
      state.sponsors.push({ id: Date.now(), path: filePath, name: req.file.originalname });
      break;
    default:
      return res.status(400).json({ error: 'Unknown target' });
  }
  broadcast();
  res.json({ ok: true, path: filePath });
});

// Remove logo/background
app.delete('/api/upload/:target', (req, res) => {
  switch (req.params.target) {
    case 'home-logo':  state.homeTeam.logo = ''; break;
    case 'away-logo':  state.awayTeam.logo = ''; break;
    case 'background': state.background = '';    break;
  }
  broadcast();
  res.json({ ok: true });
});

// Score
app.post('/api/score', (req, res) => {
  const { team, delta, value } = req.body;
  if (value !== undefined) {
    if (team === 'home') state.homeTeam.score = Math.max(0, parseInt(value));
    if (team === 'away') state.awayTeam.score = Math.max(0, parseInt(value));
  } else if (delta !== undefined) {
    if (team === 'home') state.homeTeam.score = Math.max(0, state.homeTeam.score + parseInt(delta));
    if (team === 'away') state.awayTeam.score = Math.max(0, state.awayTeam.score + parseInt(delta));
  }
  broadcast();
  res.json({ ok: true });
});

// Timer
app.post('/api/timer/start',   (req, res) => { startTimerFn(); res.json({ ok: true }); });
app.post('/api/timer/pause',   (req, res) => { pauseTimerFn(); res.json({ ok: true }); });
app.post('/api/timer/reset',   (req, res) => { resetTimerFn(); res.json({ ok: true }); });

app.post('/api/timer/set', (req, res) => {
  const total = (parseInt(req.body.minutes) || 0) * 60 + (parseInt(req.body.seconds) || 0);
  setTimerFn(total);
  res.json({ ok: true });
});

app.post('/api/timer/stoppage', (req, res) => {
  timer.stoppageTime = Math.max(0, parseInt(req.body.minutes) || 0);
  emitTimer();
  scheduleSave();
  res.json({ ok: true });
});

app.post('/api/timer/half', (req, res) => {
  timer.half = parseInt(req.body.half) === 2 ? 2 : 1;
  broadcast();
  res.json({ ok: true });
});

// Match status
app.post('/api/status', (req, res) => {
  const valid = ['pre', 'live', 'halftime', 'finished'];
  if (!valid.includes(req.body.status)) return res.status(400).json({ error: 'Invalid status' });
  state.matchStatus = req.body.status;
  if (req.body.status !== 'live' && timer.running) pauseTimerFn();
  else broadcast();
  res.json({ ok: true });
});

// Scorers
app.post('/api/scorer', (req, res) => {
  const { team, name, minute } = req.body;
  if (!name || !team) return res.status(400).json({ error: 'Missing fields' });
  state.scorers.push({ id: Date.now(), team, name: name.trim(), minute: parseInt(minute) || 0 });
  broadcast();
  res.json({ ok: true });
});

app.delete('/api/scorer/:id', (req, res) => {
  state.scorers = state.scorers.filter(s => s.id !== parseInt(req.params.id));
  broadcast();
  res.json({ ok: true });
});

// Sponsors
app.delete('/api/sponsor/:id', (req, res) => {
  state.sponsors = state.sponsors.filter(s => s.id !== parseInt(req.params.id));
  broadcast();
  res.json({ ok: true });
});

app.post('/api/sponsors/reorder', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be array' });
  const map = Object.fromEntries(state.sponsors.map(s => [s.id, s]));
  state.sponsors = ids.map(id => map[id]).filter(Boolean);
  broadcast();
  res.json({ ok: true });
});

// Lineup
app.post('/api/lineup', (req, res) => {
  const { home, away, homeCoach, awayCoach } = req.body;
  if (home) state.lineup.home = home;
  if (away) state.lineup.away = away;
  if (homeCoach !== undefined) state.lineup.homeCoach = homeCoach;
  if (awayCoach !== undefined) state.lineup.awayCoach = awayCoach;
  if (req.body.homeSubs !== undefined) state.lineup.homeSubs = req.body.homeSubs;
  if (req.body.awaySubs !== undefined) state.lineup.awaySubs = req.body.awaySubs;
  broadcast();
  res.json({ ok: true });
});
app.post('/api/lineup/show', (req, res) => { state.lineup.visible = true;  broadcast(); res.json({ ok: true }); });
app.post('/api/lineup/hide', (req, res) => { state.lineup.visible = false; broadcast(); res.json({ ok: true }); });

// Goal animation (fire-and-forget socket event, no state change)
app.post('/api/goal-animation', (req, res) => {
  io.emit('goalAnimation', { team: req.body.team || 'home' });
  res.json({ ok: true });
});

// Substitution animation (fire-and-forget, no state change)
app.post('/api/substitution', (req, res) => {
  const { team, playerOut, playerIn } = req.body;
  if (!team || !playerOut || !playerIn) return res.status(400).json({ error: 'Missing fields' });
  io.emit('substitution', {
    team,
    playerOut: playerOut.trim(),
    playerIn:  playerIn.trim(),
    minute:    Math.floor(getElapsed() / 60),
  });
  res.json({ ok: true });
});

// Full state
app.get('/api/state', (req, res) => res.json(getFullState()));

// ═══════════════════════════════════════════════
// Socket.io
// ═══════════════════════════════════════════════
io.on('connection', socket => {
  socket.emit('stateUpdate', getFullState());
});

// ═══════════════════════════════════════════════
// Start
// ═══════════════════════════════════════════════
loadState();

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║        ⚽  FOOTBALL SCOREBOARD SERVER  ⚽            ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log(`║  Local:                                              ║`);
  console.log(`║    Admin:   http://localhost:${PORT}/admin.html          ║`);
  console.log(`║    Display: http://localhost:${PORT}/display.html        ║`);
  if (ip) {
    console.log(`║  Network:                                            ║`);
    console.log(`║    Admin:   http://${ip}:${PORT}/admin.html          ║`);
    console.log(`║    Display: http://${ip}:${PORT}/display.html        ║`);
  }
  console.log('╚══════════════════════════════════════════════════════╝\n');
});
