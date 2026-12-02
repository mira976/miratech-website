const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  maxHttpBufferSize: 5e6
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const DATA_FILE = path.join(__dirname, "miratech-data.json");

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const block = () => Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join("");
  return `MIRA-${block()}-${block()}-${block()}`;
}

function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*";
  return Array.from({ length: 20 }, () => chars[crypto.randomInt(chars.length)]).join("");
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, saved) {
  if (!saved || !saved.salt || !saved.hash) return false;
  const test = crypto.scryptSync(password, saved.salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(test, "hex"), Buffer.from(saved.hash, "hex"));
}

function loadData() {
  if (fs.existsSync(DATA_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    } catch {
      return null;
    }
  }
  return null;
}

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

let db = loadData();

if (!db) {
  const bossPassword = process.env.BOSS_PASSWORD || randomPassword();
  const companyCode = process.env.COMPANY_CODE || randomCode();

  db = {
    bossPasswordHash: hashPassword(bossPassword),
    companyCode,
    devices: {}, // deviceId -> device record
    pending: {}, // deviceId -> pending record
    audit: []
  };

  saveData();

  console.log("========================================");
  console.log("MIRATECH FIRST SETUP CREDENTIALS");
  console.log("Company Code:", companyCode);
  console.log("Boss Password:", bossPassword);
  console.log("Save these now. Boss Password is stored hashed.");
  console.log("========================================");
} else {
  console.log("MiraTech data loaded.");
  console.log("Company Code:", db.companyCode);
}

const bossSockets = new Set();
const deviceSockets = new Map(); // deviceId -> socketId
const watchers = new Map(); // deviceId -> Set of boss socket ids
const controllers = new Map(); // deviceId -> boss socketId

function audit(action, details = {}) {
  const item = {
    action,
    details,
    time: new Date().toISOString()
  };
  db.audit.unshift(item);
  db.audit = db.audit.slice(0, 200);
  saveData();
  return item;
}

function publicDevice(device) {
  const online = deviceSockets.has(device.deviceId);
  return {
    deviceId: device.deviceId,
    staffName: device.staffName || "",
    hostname: device.hostname || "",
    os: device.os || "Windows",
    battery: device.battery ?? null,
    network: device.network || "",
    online,
    lastSeen: online ? "Now" : (device.lastSeen || "Offline"),
    approvedAt: device.approvedAt || ""
  };
}

function publicPending(device) {
  return {
    deviceId: device.deviceId,
    staffName: device.staffName || "",
    hostname: device.hostname || "",
    os: device.os || "Windows",
    requestedAt: device.requestedAt || "",
    online: deviceSockets.has(device.deviceId)
  };
}

function emitBossState() {
  const devices = Object.values(db.devices).map(publicDevice);
  const pending = Object.values(db.pending).map(publicPending);

  bossSockets.forEach((socketId) => {
    io.to(socketId).emit("devices-list", devices);
    io.to(socketId).emit("pending-devices", pending);
    io.to(socketId).emit("setup-info", { companyCode: db.companyCode });

    // Backward compatibility with old Boss page
    io.to(socketId).emit("agents-list", devices.map(d => ({
      id: d.deviceId,
      pc_name: d.staffName || d.hostname || d.deviceId,
      online: d.online
    })));
  });
}

function makeBossToken() {
  return crypto.randomBytes(32).toString("hex");
}

const validBossTokens = new Set();

function isBoss(socket, token) {
  return bossSockets.has(socket.id) && token && validBossTokens.has(token);
}

function getDeviceIdFromPayload(payload) {
  if (typeof payload === "string") return payload;
  if (payload && payload.deviceId) return payload.deviceId;
  if (payload && payload.id) return payload.id;
  return null;
}

io.on("connection", (socket) => {
  socket.data.role = "unknown";
  socket.data.deviceId = null;

  // =========================
  // BOSS LOGIN
  // =========================
  socket.on("boss-login", (data = {}) => {
    const password = String(data.password || "");

    if (!verifyPassword(password, db.bossPasswordHash)) {
      socket.emit("boss-login-result", { ok: false, message: "Wrong Boss Password." });
      audit("boss-login-failed", { socketId: socket.id });
      return;
    }

    const token = makeBossToken();
    validBossTokens.add(token);
    bossSockets.add(socket.id);
    socket.data.role = "boss";
    socket.data.bossToken = token;

    socket.emit("boss-login-result", { ok: true, token });
    socket.emit("setup-info", { companyCode: db.companyCode });
    emitBossState();
    audit("boss-login-success", { socketId: socket.id });
  });

  socket.on("boss-auth", (data = {}) => {
    if (data.token && validBossTokens.has(data.token)) {
      bossSockets.add(socket.id);
      socket.data.role = "boss";
      socket.data.bossToken = data.token;
      socket.emit("setup-info", { companyCode: db.companyCode });
      emitBossState();
    } else {
      socket.emit("boss-login-result", { ok: false, message: "Session expired. Login again." });
    }
  });

  // Backward compatibility: old pages used admin-join / boss-join
  socket.on("admin-join", () => {
    socket.emit("agents-list", Object.values(db.devices).map(d => ({
      id: d.deviceId,
      pc_name: d.staffName || d.hostname || d.deviceId,
      online: deviceSockets.has(d.deviceId)
    })));
  });

  socket.on("boss-join", () => {
    socket.emit("agents-list", Object.values(db.devices).map(d => ({
      id: d.deviceId,
      pc_name: d.staffName || d.hostname || d.deviceId,
      online: deviceSockets.has(d.deviceId)
    })));
  });

  socket.on("request-devices", (data = {}) => {
    if (!isBoss(socket, data.token)) return;
    emitBossState();
  });

  socket.on("regenerate-company-code", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    db.companyCode = randomCode();
    saveData();
    audit("company-code-regenerated", { by: "boss" });

    bossSockets.forEach((socketId) => {
      io.to(socketId).emit("company-code-updated", { companyCode: db.companyCode });
      io.to(socketId).emit("setup-info", { companyCode: db.companyCode });
    });
  });

  // =========================
  // DEVICE REGISTRATION
  // Agent sends: { companyCode, staffName, hostname, os, deviceId }
  // If deviceId is missing, server generates one.
  // =========================
  socket.on("device-register", (data = {}) => {
    const companyCode = String(data.companyCode || "").trim().toUpperCase();

    if (companyCode !== db.companyCode) {
      socket.emit("device-register-result", {
        ok: false,
        message: "Invalid Company Code."
      });
      audit("device-register-failed", { hostname: data.hostname || "" });
      return;
    }

    const deviceId = String(data.deviceId || ("DEV-" + crypto.randomBytes(4).toString("hex").toUpperCase())).trim();

    socket.data.role = "device";
    socket.data.deviceId = deviceId;
    deviceSockets.set(deviceId, socket.id);

    const baseRecord = {
      deviceId,
      staffName: String(data.staffName || "Staff").slice(0, 80),
      hostname: String(data.hostname || "Windows Laptop").slice(0, 120),
      os: String(data.os || "Windows").slice(0, 80),
      battery: data.battery ?? null,
      network: String(data.network || "").slice(0, 80),
      lastSeen: new Date().toISOString()
    };

    if (db.devices[deviceId]) {
      db.devices[deviceId] = {
        ...db.devices[deviceId],
        ...baseRecord
      };
      saveData();

      socket.emit("device-register-result", {
        ok: true,
        approved: true,
        deviceId,
        message: "Device approved and connected."
      });

      audit("device-reconnected", { deviceId });
    } else {
      db.pending[deviceId] = {
        ...baseRecord,
        requestedAt: new Date().toISOString()
      };
      saveData();

      socket.emit("device-register-result", {
        ok: true,
        approved: false,
        deviceId,
        message: "Waiting for Boss approval."
      });

      audit("device-pending", { deviceId, staffName: baseRecord.staffName });
    }

    emitBossState();
  });

  // Agent heartbeat / status update
  socket.on("device-heartbeat", (data = {}) => {
    const deviceId = socket.data.deviceId || data.deviceId;
    if (!deviceId) return;

    const target = db.devices[deviceId] || db.pending[deviceId];
    if (!target) return;

    target.battery = data.battery ?? target.battery;
    target.network = data.network || target.network;
    target.hostname = data.hostname || target.hostname;
    target.os = data.os || target.os;
    target.lastSeen = new Date().toISOString();

    saveData();
    emitBossState();
  });

  // Backward compatibility: old staff page used staff-join
  socket.on("staff-join", (data = {}) => {
    const deviceId = String(data.id || data.deviceId || "WS-001");
    socket.data.role = "device";
    socket.data.deviceId = deviceId;
    deviceSockets.set(deviceId, socket.id);

    if (!db.devices[deviceId] && !db.pending[deviceId]) {
      db.pending[deviceId] = {
        deviceId,
        staffName: data.staffName || data.pc_name || deviceId,
        hostname: data.pc_name || deviceId,
        os: data.os || "Windows",
        requestedAt: new Date().toISOString(),
        lastSeen: new Date().toISOString()
      };
      saveData();
    }

    emitBossState();
  });

  // =========================
  // BOSS DEVICE APPROVAL
  // =========================
  socket.on("approve-device", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    const pending = db.pending[deviceId];
    if (!pending) return;

    db.devices[deviceId] = {
      ...pending,
      approvedAt: new Date().toISOString()
    };

    delete db.pending[deviceId];
    saveData();

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("device-approved", {
        ok: true,
        deviceId,
        message: "Boss approved this device."
      });
    }

    audit("device-approved", { deviceId });
    emitBossState();
  });

  socket.on("reject-device", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    delete db.pending[deviceId];
    saveData();

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("device-rejected", {
        ok: false,
        deviceId,
        message: "Boss rejected this device."
      });
    }

    audit("device-rejected", { deviceId });
    emitBossState();
  });

  socket.on("remove-device", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    delete db.devices[deviceId];
    delete db.pending[deviceId];
    saveData();

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("device-removed", {
        deviceId,
        message: "This device was removed by Boss."
      });
    }

    audit("device-removed", { deviceId });
    emitBossState();
  });

  // =========================
  // LIVE VIEW
  // =========================
  socket.on("watch-start", (payload) => {
    const deviceId = getDeviceIdFromPayload(payload);
    const token = payload && payload.token;

    if (!deviceId) return;
    if (token && !isBoss(socket, token)) return;

    if (!watchers.has(deviceId)) watchers.set(deviceId, new Set());
    watchers.get(deviceId).add(socket.id);

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("watch-start", { deviceId });
      io.to(deviceSocketId).emit("start-stream", { deviceId });
    }

    audit("watch-start", { deviceId });
  });

  socket.on("watch-stop", (payload) => {
    const deviceId = getDeviceIdFromPayload(payload);
    if (!deviceId) return;

    if (watchers.has(deviceId)) watchers.get(deviceId).delete(socket.id);

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("watch-stop", { deviceId });
      io.to(deviceSocketId).emit("stop-stream", { deviceId });
    }

    audit("watch-stop", { deviceId });
  });

  // Old agent sends JPEG frames with event name "screen"
  socket.on("screen", (frame) => {
    const deviceId = socket.data.deviceId;
    if (!deviceId) return;
    if (!db.devices[deviceId]) return;

    const targets = new Set();

    if (watchers.has(deviceId)) {
      watchers.get(deviceId).forEach(id => targets.add(id));
    }

    const controllerId = controllers.get(deviceId);
    if (controllerId) targets.add(controllerId);

    targets.forEach((bossSocketId) => {
      io.to(bossSocketId).emit("live-frame", {
        deviceId,
        id: deviceId,
        frame
      });
    });
  });

  // New agent may send frames with this event name
  socket.on("live-frame", (data = {}) => {
    const deviceId = socket.data.deviceId || data.deviceId;
    if (!deviceId || !db.devices[deviceId]) return;

    const targets = new Set();
    if (watchers.has(deviceId)) watchers.get(deviceId).forEach(id => targets.add(id));
    const controllerId = controllers.get(deviceId);
    if (controllerId) targets.add(controllerId);

    targets.forEach((bossSocketId) => {
      io.to(bossSocketId).emit("live-frame", {
        deviceId,
        id: deviceId,
        frame: data.frame
      });
    });
  });

  // =========================
  // REMOTE CONTROL
  // =========================
  socket.on("control-start", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    if (!db.devices[deviceId]) {
      socket.emit("command-result", { ok: false, message: "Device is not approved." });
      return;
    }

    controllers.set(deviceId, socket.id);

    const deviceSocketId = deviceSockets.get(deviceId);
    if (!deviceSocketId) {
      socket.emit("command-result", { ok: false, message: "Device is offline." });
      return;
    }

    io.to(deviceSocketId).emit("control-start", { deviceId });
    io.to(deviceSocketId).emit("start-stream", { deviceId });

    audit("control-start", { deviceId });
    socket.emit("command-result", { ok: true, message: "Remote control started for " + deviceId });
  });

  socket.on("control-stop", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    controllers.delete(deviceId);

    const deviceSocketId = deviceSockets.get(deviceId);
    if (deviceSocketId) {
      io.to(deviceSocketId).emit("control-stop", { deviceId });
      io.to(deviceSocketId).emit("stop-stream", { deviceId });
    }

    audit("control-stop", { deviceId });
  });

  socket.on("remote-input", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    if (!db.devices[deviceId]) return;
    if (controllers.get(deviceId) !== socket.id) return;

    const deviceSocketId = deviceSockets.get(deviceId);
    if (!deviceSocketId) return;

    io.to(deviceSocketId).emit("remote-input", {
      deviceId,
      input: data.input
    });
  });

  // =========================
  // DEVICE COMMANDS: LOCK / RESTART / SHUTDOWN
  // =========================
  socket.on("device-command", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceId = data.deviceId;
    const command = String(data.command || "").toLowerCase();
    const allowed = ["lock", "restart", "shutdown", "screenshot"];

    if (!allowed.includes(command)) {
      socket.emit("command-result", { ok: false, message: "Invalid command." });
      return;
    }

    if (!db.devices[deviceId]) {
      socket.emit("command-result", { ok: false, message: "Device is not approved." });
      return;
    }

    const deviceSocketId = deviceSockets.get(deviceId);
    if (!deviceSocketId) {
      socket.emit("command-result", { ok: false, message: "Device is offline. Command not sent." });
      audit("command-offline", { deviceId, command });
      return;
    }

    io.to(deviceSocketId).emit("device-command", { deviceId, command });
    io.to(deviceSocketId).emit("command", { deviceId, command });

    audit("device-command", { deviceId, command });
    socket.emit("command-result", {
      ok: true,
      message: command.toUpperCase() + " command sent to " + deviceId
    });
  });

  socket.on("command-result", (data = {}) => {
    const deviceId = socket.data.deviceId;
    if (!deviceId) return;

    bossSockets.forEach((bossSocketId) => {
      io.to(bossSocketId).emit("command-result", {
        ok: data.ok !== false,
        deviceId,
        message: data.message || "Device confirmed command."
      });
    });

    audit("device-command-result", { deviceId, message: data.message || "" });
  });

  // =========================
  // WEBRTC SIGNALING
  // Boss <-> Agent
  // =========================
  socket.on("webrtc-offer", (data = {}) => {
    const deviceId = socket.data.deviceId || data.deviceId;
    if (!deviceId) return;

    const bossSocketId = controllers.get(deviceId);
    if (!bossSocketId) return;

    io.to(bossSocketId).emit("webrtc-offer", {
      deviceId,
      offer: data.offer
    });
  });

  socket.on("webrtc-answer", (data = {}) => {
    if (!isBoss(socket, data.token)) return;

    const deviceSocketId = deviceSockets.get(data.deviceId);
    if (!deviceSocketId) return;

    io.to(deviceSocketId).emit("webrtc-answer", {
      deviceId: data.deviceId,
      answer: data.answer
    });
  });

  socket.on("webrtc-ice", (data = {}) => {
    // From Boss to Agent
    if (socket.data.role === "boss") {
      if (!isBoss(socket, data.token)) return;
      const deviceSocketId = deviceSockets.get(data.deviceId);
      if (deviceSocketId) {
        io.to(deviceSocketId).emit("webrtc-ice", {
          deviceId: data.deviceId,
          candidate: data.candidate
        });
      }
      return;
    }

    // From Agent to Boss
    const deviceId = socket.data.deviceId || data.deviceId;
    const bossSocketId = controllers.get(deviceId);
    if (bossSocketId) {
      io.to(bossSocketId).emit("webrtc-ice", {
        deviceId,
        candidate: data.candidate
      });
    }
  });

  // =========================
  // DISCONNECT
  // =========================
  socket.on("disconnect", () => {
    if (socket.data.bossToken) {
      validBossTokens.delete(socket.data.bossToken);
    }

    bossSockets.delete(socket.id);

    const deviceId = socket.data.deviceId;
    if (deviceId && deviceSockets.get(deviceId) === socket.id) {
      deviceSockets.delete(deviceId);

      const target = db.devices[deviceId] || db.pending[deviceId];
      if (target) {
        target.lastSeen = new Date().toISOString();
        saveData();
      }

      audit("device-disconnected", { deviceId });
    }

    watchers.forEach((set) => set.delete(socket.id));

    controllers.forEach((bossSocketId, controlledDeviceId) => {
      if (bossSocketId === socket.id) controllers.delete(controlledDeviceId);
    });

    emitBossState();
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "MiraTech Remote Control v2",
    devices: Object.keys(db.devices).length,
    pending: Object.keys(db.pending).length,
    online: deviceSockets.size
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log("MiraTech Remote Control v2 running on " + PORT);
});
