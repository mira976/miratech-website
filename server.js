const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'miratech-data.json');

// HARDCODED BOSS LOGIN
const BOSS_PASSWORD = '20085327@MCH';
const COMPANY_CODE = 'MIRA-VKLQ-VJ5A-MXZV';

app.use(express.json({ limit: '20mb' }));
app.use(express.static(__dirname));

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function loadDb() {
  let db = null;

  if (fs.existsSync(DATA_FILE)) {
    try {
      db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    } catch {
      db = null;
    }
  }

  if (!db) {
    db = {
      companyCode: COMPANY_CODE,
      bossPasswordHash: hashPassword(BOSS_PASSWORD),
      sessions: {},
      devices: {},
      pendingDevices: {}
    };
  }

  // Force hardcoded login every startup
  db.companyCode = COMPANY_CODE;
  db.bossPasswordHash = hashPassword(BOSS_PASSWORD);
  db.sessions = db.sessions || {};
  db.devices = db.devices || {};
  db.pendingDevices = db.pendingDevices || {};

  saveDb(db);
  return db;
}

function saveDb(db) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

let db = loadDb();

function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}

function getBossFromReq(req) {
  const token = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
  if (!token || !db.sessions[token]) return false;
  return true;
}

function publicState() {
  return {
    companyCode: db.companyCode,
    devices: Object.values(db.devices),
    pendingDevices: Object.values(db.pendingDevices)
  };
}

function broadcastState() {
  io.to('boss').emit('state-update', publicState());
}

app.post('/api/login', (req, res) => {
  const { password } = req.body || {};

  if (!password || hashPassword(password) !== db.bossPasswordHash) {
    return res.status(401).json({ ok: false, message: 'Wrong Boss Password' });
  }

  const token = makeToken();
  db.sessions[token] = { createdAt: Date.now() };
  saveDb(db);

  res.json({ ok: true, token, companyCode: db.companyCode });
});

app.get('/api/me', (req, res) => {
  if (!getBossFromReq(req)) {
    return res.status(401).json({ ok: false, message: 'Not logged in' });
  }
  res.json({ ok: true, companyCode: db.companyCode });
});

app.get('/api/state', (req, res) => {
  if (!getBossFromReq(req)) {
    return res.status(401).json({ ok: false, message: 'Not logged in' });
  }
  res.json({ ok: true, state: publicState() });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token) delete db.sessions[token];
  saveDb(db);
  res.json({ ok: true });
});

io.on('connection', (socket) => {
  const token = socket.handshake.auth?.token;

  if (token && db.sessions[token]) {
    socket.join('boss');
    socket.isBoss = true;
    socket.emit('state-update', publicState());
  }

  socket.on('boss-auth', (data) => {
    if (data?.token && db.sessions[data.token]) {
      socket.join('boss');
      socket.isBoss = true;
      socket.emit('state-update', publicState());
    }
  });

  socket.on('device-register', (data) => {
    const { companyCode, deviceId, staffName, hostname, os } = data || {};

    if (!deviceId || companyCode !== db.companyCode) {
      socket.emit('device-error', { message: 'Invalid Company Code' });
      return;
    }

    socket.deviceId = deviceId;
    socket.join('device:' + deviceId);

    const device = {
      deviceId,
      staffName: staffName || 'Staff',
      hostname: hostname || 'Windows PC',
      os: os || 'Windows',
      online: true,
      lastSeen: Date.now(),
      socketId: socket.id
    };

    if (db.devices[deviceId]) {
      db.devices[deviceId] = { ...db.devices[deviceId], ...device };
      socket.emit('device-approved', { deviceId });
    } else {
      db.pendingDevices[deviceId] = device;
      socket.emit('device-pending', { deviceId });
    }

    saveDb(db);
    broadcastState();
  });

  socket.on('approve-device', (data) => {
    if (!socket.isBoss) return;
    const deviceId = data?.deviceId;
    if (!deviceId || !db.pendingDevices[deviceId]) return;

    db.devices[deviceId] = db.pendingDevices[deviceId];
    delete db.pendingDevices[deviceId];

    saveDb(db);
    io.to('device:' + deviceId).emit('device-approved', { deviceId });
    broadcastState();
  });

  socket.on('remove-device', (data) => {
    if (!socket.isBoss) return;
    const deviceId = data?.deviceId;
    if (!deviceId) return;

    delete db.devices[deviceId];
    delete db.pendingDevices[deviceId];

    saveDb(db);
    broadcastState();
  });

  socket.on('device-command', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('device-command', data);
  });

  socket.on('control-start', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('control-start', data);
  });

  socket.on('watch-start', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('watch-start', data);
  });

  socket.on('control-stop', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('control-stop', data);
  });

  socket.on('input-event', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('input-event', data);
  });

  socket.on('request-screen', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('request-screen', data);
  });

  socket.on('device-message', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('device-message', data);
  });

  socket.on('screen', (data) => {
    io.to('boss').emit('live-frame', data);
  });

  socket.on('webrtc-offer', (data) => {
    io.to('boss').emit('webrtc-offer', data);
  });

  socket.on('webrtc-answer', (data) => {
    if (!socket.isBoss) return;
    io.to('device:' + data.deviceId).emit('webrtc-answer', data);
  });

  socket.on('webrtc-ice', (data) => {
    if (socket.isBoss) {
      io.to('device:' + data.deviceId).emit('webrtc-ice', data);
    } else {
      io.to('boss').emit('webrtc-ice', data);
    }
  });

  socket.on('disconnect', () => {
    if (socket.deviceId) {
      if (db.devices[socket.deviceId]) {
        db.devices[socket.deviceId].online = false;
        db.devices[socket.deviceId].lastSeen = Date.now();
      }
      if (db.pendingDevices[socket.deviceId]) {
        db.pendingDevices[socket.deviceId].online = false;
        db.pendingDevices[socket.deviceId].lastSeen = Date.now();
      }
      saveDb(db);
      broadcastState();
    }
  });
});

server.listen(PORT, () => {
  console.log('MiraTech server running on port ' + PORT);
  console.log('Company Code: ' + COMPANY_CODE);
  console.log('Boss Password: ' + BOSS_PASSWORD);
});
