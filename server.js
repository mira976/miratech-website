const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 5e6,
  perMessageDeflate: false,
  pingInterval: 10000,
  pingTimeout: 20000
});

const PORT = process.env.PORT || 3000;
const COMPANY_CODE = 'MIRA-VKLQ-VJ5A-MXZV';
const BOSS_PASSWORD = '20085327@MCH';
const BOSS_TOKEN = 'miratech-boss-token-20085327';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'boss.html'));
});

app.get('/boss.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'boss.html'));
});

app.get('/staff.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'staff.html'));
});

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'MiraTech', time: new Date().toISOString() });
});

let devices = {};
let pendingDevices = {};

function isBoss(socket) {
  return socket.data && socket.data.isBoss === true;
}

function sendListsToBosses() {
  const deviceList = Object.values(devices);
  const pendingList = Object.values(pendingDevices);

  io.sockets.sockets.forEach((socket) => {
    if (isBoss(socket)) {
      socket.emit('devices-list', deviceList);
      socket.emit('pending-devices', pendingList);
      socket.emit('setup-info', { companyCode: COMPANY_CODE });
    }
  });
}

function getDeviceSocket(deviceId) {
  const device = devices[deviceId] || pendingDevices[deviceId];
  if (!device || !device.socketId) return null;
  return io.sockets.sockets.get(device.socketId);
}

function bossIsWatching(socket, deviceId) {
  return socket.data && socket.data.watching && socket.data.watching.has(deviceId);
}

io.on('connection', (socket) => {
  socket.data.isBoss = false;
  socket.data.watching = new Set();

  socket.on('boss-login', ({ password }) => {
    if (password === BOSS_PASSWORD) {
      socket.data.isBoss = true;
      socket.emit('boss-login-result', { ok: true, token: BOSS_TOKEN });
      socket.emit('setup-info', { companyCode: COMPANY_CODE });
      sendListsToBosses();
    } else {
      socket.emit('boss-login-result', { ok: false, message: 'Wrong Boss Password.' });
    }
  });

  socket.on('boss-auth', ({ token }) => {
    if (token === BOSS_TOKEN) {
      socket.data.isBoss = true;
      socket.emit('boss-auth-result', { ok: true });
      socket.emit('setup-info', { companyCode: COMPANY_CODE });
      sendListsToBosses();
    } else {
      socket.emit('boss-auth-result', { ok: false });
    }
  });

  socket.on('request-devices', () => {
    if (!isBoss(socket)) return;
    sendListsToBosses();
  });

  socket.on('device-register', (data) => {
    if (!data || data.companyCode !== COMPANY_CODE) {
      socket.emit('device-error', { message: 'Wrong Company Code.' });
      return;
    }

    const deviceId = data.deviceId;
    socket.data.deviceId = deviceId;

    const deviceInfo = {
      deviceId,
      staffName: data.staffName || 'Staff',
      hostname: data.hostname || 'MIRATECH-' + deviceId,
      os: data.os || 'Web Browser',
      online: true,
      socketId: socket.id,
      lastSeen: new Date().toLocaleString(),
      requestedAt: new Date().toLocaleString()
    };

    if (devices[deviceId]) {
      devices[deviceId] = { ...devices[deviceId], ...deviceInfo, online: true };
      socket.emit('device-approved', { deviceId });
    } else {
      pendingDevices[deviceId] = deviceInfo;
      socket.emit('device-pending', { deviceId });
    }

    sendListsToBosses();
  });

  socket.on('approve-device', ({ deviceId }) => {
    if (!isBoss(socket)) return;

    const pending = pendingDevices[deviceId];
    if (!pending) return;

    devices[deviceId] = { ...pending, online: true, lastSeen: new Date().toLocaleString() };
    delete pendingDevices[deviceId];

    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('device-approved', { deviceId });

    sendListsToBosses();
  });

  socket.on('reject-device', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    delete pendingDevices[deviceId];
    sendListsToBosses();
  });

  socket.on('remove-device', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    delete devices[deviceId];
    delete pendingDevices[deviceId];
    sendListsToBosses();
  });

  socket.on('watch-start', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    socket.data.watching.add(deviceId);
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) {
      staffSocket.emit('watch-start', { deviceId });
      staffSocket.emit('request-screen', { deviceId });
    }
  });

  socket.on('watch-stop', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    socket.data.watching.delete(deviceId);
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('watch-stop', { deviceId });
  });

  socket.on('control-start', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    socket.data.watching.add(deviceId);
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) {
      staffSocket.emit('control-start', { deviceId });
      staffSocket.emit('request-screen', { deviceId });
    }
  });

  socket.on('control-stop', ({ deviceId }) => {
    if (!isBoss(socket)) return;
    socket.data.watching.delete(deviceId);
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('control-stop', { deviceId });
  });

  socket.on('device-message', ({ deviceId, message }) => {
    if (!isBoss(socket)) return;
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('device-message', { message });
  });

  socket.on('device-command', ({ deviceId, command }) => {
    if (!isBoss(socket)) return;
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('device-command', { command });
    socket.emit('command-result', { message: command + ' command sent to ' + deviceId });
  });

  socket.on('remote-input', ({ deviceId, input }) => {
    if (!isBoss(socket)) return;
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('remote-input', { input });
  });

  socket.on('screen', (data) => {
    const deviceId = data.deviceId || socket.data.deviceId;
    const image = data.image || data.frame;
    if (!deviceId || !image) return;

    if (devices[deviceId]) {
      devices[deviceId].online = true;
      const now = Date.now();
      if (!devices[deviceId]._lastSeenAt || now - devices[deviceId]._lastSeenAt > 5000) {
        devices[deviceId]._lastSeenAt = now;
        devices[deviceId].lastSeen = new Date().toLocaleString();
      }
    }

    io.sockets.sockets.forEach((s) => {
      if (isBoss(s) && bossIsWatching(s, deviceId)) {
        s.volatile.emit('live-frame', { deviceId, frame: image, image });
      }
    });
  });

  socket.on('webrtc-offer', (data) => {
    io.sockets.sockets.forEach((s) => {
      if (isBoss(s)) s.emit('webrtc-offer', data);
    });
  });

  socket.on('webrtc-answer', ({ deviceId, answer }) => {
    if (!isBoss(socket)) return;
    const staffSocket = getDeviceSocket(deviceId);
    if (staffSocket) staffSocket.emit('webrtc-answer', { answer });
  });

  socket.on('webrtc-ice', (data) => {
    if (isBoss(socket)) {
      const staffSocket = getDeviceSocket(data.deviceId);
      if (staffSocket) staffSocket.emit('webrtc-ice', data);
    } else {
      io.sockets.sockets.forEach((s) => {
        if (isBoss(s)) s.emit('webrtc-ice', data);
      });
    }
  });

  socket.on('disconnect', () => {
    const deviceId = socket.data.deviceId;
    if (deviceId && devices[deviceId]) {
      devices[deviceId].online = false;
      devices[deviceId].lastSeen = new Date().toLocaleString();
    }
    if (deviceId && pendingDevices[deviceId]) {
      delete pendingDevices[deviceId];
    }
    sendListsToBosses();
  });
});

server.listen(PORT, () => {
  console.log('MiraTech server running on port ' + PORT);
  console.log('Company Code: ' + COMPANY_CODE);
  console.log('Boss Password: ' + BOSS_PASSWORD);
});
