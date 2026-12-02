const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));

let staffList = {};

io.on("connection", (socket) => {
  socket.on("staff-join", (data) => {
    staffList[socket.id] = data.pc_name;
    io.emit("staff-list", staffList);
  });

  socket.on("screen", (data) => {
    socket.broadcast.emit("screen-" + socket.id, data);
  });

  socket.on("boss-join", () => {
    socket.emit("staff-list", staffList);
  });

  socket.on("disconnect", () => {
    delete staffList[socket.id];
    io.emit("staff-list", staffList);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("MiraTech running on " + PORT));
