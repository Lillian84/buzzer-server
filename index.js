const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

const rooms = new Map();

app.get('/health', (_, res) => res.json({ status: 'ok', rooms: rooms.size }));

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function getSubnet(ip) {
  const clean = (ip || '').replace(/^::ffff:/, '').split(',')[0].trim();
  const parts = clean.split('.');
  return parts.length === 4 ? parts.slice(0, 3).join('.') : 'local';
}

function getIp(socket) {
  return socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '';
}

function getRoom(socket) {
  const code = socket.data.roomCode;
  return code ? rooms.get(code) : null;
}

function publicRoom(room) {
  const { subnet, ...pub } = room;
  return pub;
}

io.on('connection', (socket) => {
  const ip = getIp(socket);
  const subnet = getSubnet(ip);
  console.log(`+ ${socket.id} subnet=${subnet}`);

  socket.on('get-rooms', () => {
    const nearby = [];
    for (const [code, room] of rooms) {
      if (room.subnet === subnet && room.state === 'waiting') {
        nearby.push({ code, hostName: room.hostName, playerCount: room.players.length });
      }
    }
    socket.emit('rooms-list', nearby);
  });

  socket.on('check-room', (code, callback) => {
    const upperCode = (code || '').toUpperCase();
    const room = rooms.get(upperCode);
    const exists = !!room && room.state === 'waiting';
    if (typeof callback === 'function') callback({ exists });
  });

  socket.on('create-room', ({ playerName }) => {
    const code = makeRoomCode();
    const player = { id: socket.id, name: playerName, score: 0, isHost: true };
    const room = {
      code,
      hostId: socket.id,
      hostName: playerName,
      players: [player],
      state: 'waiting',
      subnet,
      settings: { competitive: true, pointsEnabled: true, pointsPerBuzz: 1 },
      currentBuzz: null,
      buzzQueue: [],
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.emit('room-created', { code, room: publicRoom(room) });
    console.log(`Room ${code} created by ${playerName}`);
  });

  socket.on('join-room', ({ code, playerName }) => {
    const upperCode = (code || '').toUpperCase();
    const room = rooms.get(upperCode);
    if (!room) return socket.emit('room-error', 'Room not found');
    if (room.state !== 'waiting') return socket.emit('room-error', 'Game already in progress');
    if (room.players.length >= 12) return socket.emit('room-error', 'Room is full');

    const player = { id: socket.id, name: playerName, score: 0, isHost: false };
    room.players.push(player);
    socket.join(upperCode);
    socket.data.roomCode = upperCode;
    socket.emit('room-joined', { room: publicRoom(room) });
    socket.to(upperCode).emit('player-joined', { player, players: room.players });
    console.log(`${playerName} joined room ${upperCode}`);
  });

  socket.on('start-game', ({ competitive, pointsEnabled, pointsPerBuzz }) => {
    const room = getRoom(socket);
    if (!room || room.hostId !== socket.id) return;
    room.state = 'playing';
    const enabled = competitive && pointsEnabled;
    room.settings = {
      competitive: !!competitive,
      pointsEnabled: !!enabled,
      pointsPerBuzz: enabled ? Math.max(1, parseInt(pointsPerBuzz, 10) || 1) : 1,
    };
    io.to(room.code).emit('game-started', { settings: room.settings });
    console.log(`Game started in room ${room.code}`);
  });

  socket.on('buzz', () => {
    const room = getRoom(socket);
    if (!room || room.state !== 'playing') return;
    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;
    // Ignore if this player already buzzed this round
    if (room.buzzQueue.some((b) => b.playerId === socket.id)) return;

    const position = room.buzzQueue.length + 1;
    const entry = { playerId: socket.id, playerName: player.name, position };
    room.buzzQueue.push(entry);

    // First buzz sets currentBuzz and notifies everyone (host sees the banner)
    if (position === 1) {
      room.currentBuzz = entry;
      io.to(room.code).emit('player-buzzed', room.currentBuzz);
    }

    // Tell only this player their position in line
    socket.emit('your-position', { position });
    console.log(`${player.name} buzzed ${position} in room ${room.code}`);
  });

  socket.on('award-point', () => {
    const room = getRoom(socket);
    if (!room || room.hostId !== socket.id || !room.currentBuzz) return;
    if (room.settings.competitive) {
      const player = room.players.find((p) => p.id === room.currentBuzz.playerId);
      if (player) player.score += room.settings.pointsPerBuzz; // defaults to 1 when points display is disabled
    }
    const buzz = room.currentBuzz;
    room.currentBuzz = null;
    room.buzzQueue = [];
    io.to(room.code).emit('round-over', { awarded: true, players: room.players, buzz });
  });

  socket.on('dismiss-buzz', () => {
    const room = getRoom(socket);
    if (!room || room.hostId !== socket.id || !room.currentBuzz) return;
    const buzz = room.currentBuzz;
    room.currentBuzz = null;
    room.buzzQueue = [];
    io.to(room.code).emit('round-over', { awarded: false, players: room.players, buzz });
  });

  socket.on('end-game', () => {
    const room = getRoom(socket);
    if (!room || room.hostId !== socket.id) return;
    room.state = 'ended';
    io.to(room.code).emit('game-ended', { players: room.players });
    rooms.delete(room.code);
    console.log(`Room ${room.code} ended`);
  });

  socket.on('disconnect', () => {
    const room = getRoom(socket);
    if (!room) return;
    if (room.hostId === socket.id) {
      io.to(room.code).emit('host-disconnected');
      rooms.delete(room.code);
      console.log(`Room ${room.code} closed (host left)`);
    } else {
      room.players = room.players.filter((p) => p.id !== socket.id);
      if (room.currentBuzz?.playerId === socket.id) {
        room.currentBuzz = null;
        io.to(room.code).emit('buzz-cleared');
      }
      io.to(room.code).emit('player-left', { playerId: socket.id, players: room.players });
    }
  });
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Buzzer server on port ${PORT}`);
});
