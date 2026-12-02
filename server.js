const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));

let agents = {}; // socketId -> { id: "WS-001", pc_name: "..." }
let watchers = {}; // agentId -> Set of admin socket ids

io.on("connection", (socket) => {
  socket.on("admin-join", () => {
    socket.emit("agents-list", Object.values(agents));
  });

  socket.on("boss-join", () => {
    socket.emit("agents-list", Object.values(agents));
  });

  socket.on("staff-join", (data) => {
    agents[socket.id] = {
      id: data.id || "WS-001",
      pc_name: data.pc_name || data.id || "Unknown PC"
    };
    io.emit("agents-list", Object.values(agents));
  });

  socket.on("watch-start", (agentId) => {
    if (!watchers[agentId]) watchers[agentId] = new Set();
    watchers[agentId].add(socket.id);
  });

  socket.on("watch-stop", (agentId) => {
    if (watchers[agentId]) watchers[agentId].delete(socket.id);
  });

  socket.on("screen", (data) => {
    const agent = agents[socket.id];
    if (!agent) return;
    const targets = watchers[agent.id];
    if (!targets) return;
    targets.forEach((adminId) => {
      io.to(adminId).emit("live-frame", { id: agent.id, frame: data });
    });
  });

  socket.on("disconnect", () => {
    delete agents[socket.id];
    Object.keys(watchers).forEach((agentId) => watchers[agentId].delete(socket.id));
    io.emit("agents-list", Object.values(agents));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("MiraTech running on " + PORT));
