const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const ROT = require("rot-js");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*", methods: ["GET", "POST"] } });

const mapWidth = 50,
  mapHeight = 30;
let map = [],
  players = {},
  enemies = [];
let gameStarted = false,
  gameOver = false,
  turnActive = false,
  lockedPlayers = new Set(),
  turnTimeout = null;
const turnDuration = 10000; // 10 seconds
const actionCooldown = 150; // Client cooldown is 200ms, server enforces 150ms
const restartDelay = 5000; // 5-second countdown for restart
let restartTimer = null,
  restartCountdown = 0;

function generateMap() {
  map = Array(mapHeight)
    .fill()
    .map(() => Array(mapWidth).fill("#"));
  const dungeon = new ROT.Map.Digger(mapWidth, mapHeight);
  dungeon.create((x, y, value) => {
    map[y][x] = value ? "#" : ".";
  });

  const freeCells = [];
  for (let y = 0; y < mapHeight; y++)
    for (let x = 0; x < mapWidth; x++) if (map[y][x] === ".") freeCells.push({ x, y });

  enemies = Array(5)
    .fill()
    .map(() => {
      const pos = freeCells.splice(Math.floor(Math.random() * freeCells.length), 1)[0];
      return pos
        ? {
            x: pos.x,
            y: pos.y,
            char: "g",
            hp: 5,
            stepsTaken: 0,
            fleeSteps: Math.floor(Math.random() * 3) + 3, // Random 3-5 steps
            isResting: false
          }
        : null;
    })
    .filter(Boolean);
  return freeCells;
}

function emitUpdate() {
  io.emit("update", { players, enemies, gameOver });
}

function startTurn() {
  if (gameOver || !gameStarted || restartCountdown > 0) return;
  turnActive = true;
  lockedPlayers.clear();
  for (const id in players) {
    players[id].lockedAction = null;
  }
  io.emit("startTurn");
  turnTimeout = setTimeout(processTurn, turnDuration);
}

function processTurn() {
  clearTimeout(turnTimeout);
  turnActive = false;
  Object.values(players).forEach((player) => {
    if (player.lockedAction && player.alive) {
      resolvePlayerAction(player, player.lockedAction);
    }
  });
  resolveEnemyTurn();
  emitUpdate();
  if (!gameOver) startTurn();
}

function startRestartCountdown(socketId) {
  if (restartTimer) return; // Prevent multiple countdowns
  restartCountdown = 5;
  io.emit("log", { message: `${players[socketId].name} requested a restart.`, color: "yellow" });
  io.emit("restartCountdown", { seconds: restartCountdown });
  restartTimer = setInterval(() => {
    restartCountdown--;
    if (restartCountdown <= 0) {
      clearInterval(restartTimer);
      restartTimer = null;
      resetGame();
    } else {
      io.emit("restartCountdown", { seconds: restartCountdown });
    }
  }, 1000);
}

function resetGame() {
  clearTimeout(turnTimeout);
  clearInterval(restartTimer);
  restartTimer = null;
  restartCountdown = 0;
  gameStarted = false;
  gameOver = false;
  enemies = [];
  const freeCells = generateMap();
  for (const id in players) {
    const pos = freeCells.splice(Math.floor(Math.random() * freeCells.length), 1)[0];
    if (pos) {
      players[id].x = pos.x;
      players[id].y = pos.y;
      players[id].hp = 10;
      players[id].alive = true;
      players[id].lastActionTime = 0;
      players[id].lockedAction = null;
    }
  }
  if (Object.keys(players).length >= 2) {
    gameStarted = true;
    io.emit("start", { message: "Game restarted!" });
    startTurn();
  }
  for (const id in players) {
    io.to(id).emit("init", {
      playerId: id,
      players,
      enemies,
      map,
      gameOver
    });
  }
  emitUpdate();
}

io.on("connection", (socket) => {
  if (Object.keys(players).length >= 2 || gameOver) {
    socket.emit("error", gameOver ? "Game is over." : "Game full.");
    socket.disconnect();
    return;
  }

  let freeCells = generateMap().filter((cell) => !Object.values(players).some((p) => p.x === cell.x && p.y === cell.y));
  if (!freeCells.length) {
    socket.emit("error", "No spawn position.");
    socket.disconnect();
    return;
  }

  const pos = freeCells[Math.floor(Math.random() * freeCells.length)];
  players[socket.id] = {
    id: socket.id,
    name: `Player ${Object.keys(players).length ? "P" : "@"}`,
    x: pos.x,
    y: pos.y,
    char: Object.keys(players).length ? "P" : "@",
    hp: 10,
    alive: true,
    lastActionTime: 0,
    lockedAction: null
  };

  socket.emit("init", {
    playerId: socket.id,
    players,
    enemies,
    map,
    gameOver
  });
  emitUpdate();

  if (Object.keys(players).length === 2 && !gameStarted) {
    gameStarted = true;
    io.emit("start", { message: "Game started!" });
    startTurn();
  } else if (!gameStarted) {
    socket.emit("waiting", "Waiting for another player...");
  }

  socket.on("action", (data) => {
    if (
      !gameStarted ||
      gameOver ||
      !turnActive ||
      !players[socket.id]?.alive ||
      restartCountdown > 0 ||
      lockedPlayers.has(socket.id)
    )
      return;
    const player = players[socket.id];
    const now = Date.now();
    if (now - player.lastActionTime < actionCooldown) return;
    player.lastActionTime = now;
    player.lockedAction = data;
    lockedPlayers.add(socket.id);
    if (lockedPlayers.size === Object.keys(players).length) {
      clearTimeout(turnTimeout);
      processTurn();
    }
  });

  socket.on("requestRestart", () => {
    if (!players[socket.id] || restartCountdown > 0 || !gameStarted) return;
    startRestartCountdown(socket.id);
  });

  socket.on("disconnect", () => {
    const player = players[socket.id];
    if (player) {
      io.emit("log", { message: `${player.name} disconnected.`, color: "red" });
      delete players[socket.id];
      if (Object.keys(players).length < 2) {
        clearTimeout(turnTimeout);
        clearInterval(restartTimer);
        restartTimer = null;
        restartCountdown = 0;
        gameStarted = gameOver = false;
        generateMap();
      }
      emitUpdate();
      const alivePlayers = Object.values(players).filter((p) => p.alive);
      if (alivePlayers.length === 1 && !gameOver && restartCountdown === 0) {
        gameOver = true;
        io.emit("gameEnd", { winnerId: alivePlayers[0].id, winner: alivePlayers[0].name });
      }
    }
  });
});

function resolvePlayerAction(player, action) {
  if (action && action.action === "move") {
    const newX = player.x + action.dx,
      newY = player.y + action.dy;
    if (newX >= 0 && newX < mapWidth && newY >= 0 && newY < mapHeight && map[newY][newX] === ".") {
      let blocked = false;
      for (const otherId in players) {
        if (
          otherId !== player.id &&
          players[otherId].alive &&
          players[otherId].x === newX &&
          players[otherId].y === newY
        ) {
          players[otherId].hp -= 2;
          io.emit("log", { message: `${player.name} attacks ${players[otherId].name} for 2 damage.`, color: "red" });
          if (players[otherId].hp <= 0) {
            players[otherId].alive = false;
            io.emit("log", { message: `${players[otherId].name} defeated.`, color: "red" });
            io.to(otherId).emit("gameOver", { playerId: otherId });
            const alivePlayers = Object.values(players).filter((p) => p.alive);
            if (alivePlayers.length <= 1 && restartCountdown === 0) {
              gameOver = true;
              io.emit("gameEnd", { winnerId: alivePlayers[0]?.id, winner: alivePlayers[0]?.name || null });
            }
          }
          blocked = true;
          break;
        }
      }
      for (let i = 0; i < enemies.length; i++) {
        const enemy = enemies[i];
        if (enemy.x === newX && enemy.y === newY) {
          enemy.hp -= 2;
          io.emit("log", { message: `${player.name} attacks goblin for 2 damage.`, color: "red" });
          if (enemy.hp <= 0) {
            enemies.splice(i, 1);
            io.emit("log", { message: "Goblin defeated.", color: "green" });
          }
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        player.x = newX;
        player.y = newY;
        io.emit("log", { message: `${player.name} moves ${action.direction}.`, color: "white" });
      }
    }
  }
}

function resolveEnemyTurn() {
  const alivePlayers = Object.values(players).filter((p) => p.alive);
  if (!alivePlayers.length) return;
  enemies.forEach((enemy, index) => {
    let playerVisible = false;
    const enemyFOV = new ROT.FOV.PreciseShadowcasting((x, y) => {
      if (x < 0 || x >= mapWidth || y < 0 || y >= mapHeight) return false;
      return map[y][x] !== "#";
    });
    let visiblePlayers = [];
    enemyFOV.compute(enemy.x, enemy.y, 10, (x, y) => {
      alivePlayers.forEach((player) => {
        if (x === player.x && y === player.y) {
          playerVisible = true;
          visiblePlayers.push(player);
        }
      });
    });

    if (!playerVisible) {
      // Reset steps if no player visible
      enemy.stepsTaken = 0;
      enemy.isResting = false;
      return; // Stay put
    }

    let targetPlayer = visiblePlayers[0];
    let minDistance = Infinity;
    for (const player of visiblePlayers) {
      const distance = Math.abs(player.x - enemy.x) + Math.abs(player.y - enemy.y);
      if (distance < minDistance) {
        minDistance = distance;
        targetPlayer = player;
      }
    }

    if (enemy.isResting) {
      enemy.isResting = false;
      enemy.stepsTaken = 0;
      enemy.fleeSteps = Math.floor(Math.random() * 3) + 3; // New random flee duration
      io.emit("log", { message: `Goblin ${index + 1} rests.`, color: "yellow" });
      return;
    }

    if (enemy.hp <= 2) {
      // Flee
      const possibleMoves = [];
      const dirs = [
        [0, 1],
        [0, -1],
        [1, 0],
        [-1, 0]
      ];
      dirs.forEach((d) => {
        const nx = enemy.x + d[0];
        const ny = enemy.y + d[1];
        if (
          nx >= 0 &&
          nx < mapWidth &&
          ny >= 0 &&
          ny < mapHeight &&
          map[ny][nx] === "." &&
          !enemies.some((e, i) => i !== index && e.x === nx && e.y === ny) &&
          !alivePlayers.some((p) => p.x === nx && p.y === ny)
        ) {
          possibleMoves.push({ x: nx, y: ny });
        }
      });
      if (possibleMoves.length > 0) {
        possibleMoves.sort((a, b) => {
          const distA = Math.abs(a.x - targetPlayer.x) + Math.abs(a.y - targetPlayer.y);
          const distB = Math.abs(b.x - targetPlayer.x) + Math.abs(b.y - targetPlayer.y);
          return distB - distA; // Maximize distance
        });
        const next = possibleMoves[0];
        enemy.x = next.x;
        enemy.y = next.y;
        enemy.stepsTaken++;
        io.emit("log", { message: `Goblin ${index + 1} flees.`, color: "yellow" });
        if (enemy.stepsTaken >= enemy.fleeSteps) {
          enemy.isResting = true;
        }
      }
      return;
    }

    // Reset steps when switching to chase
    enemy.stepsTaken = 0;
    enemy.isResting = false;

    // Chase
    const path = [];
    new ROT.Path.AStar(
      targetPlayer.x,
      targetPlayer.y,
      (x, y) => {
        if (x < 0 || x >= mapWidth || y < 0 || y >= mapHeight || map[y][x] === "#") return false;
        return (
          !enemies.some((e, i) => i !== index && e.x === x && e.y === y) ||
          (x === targetPlayer.x && y === targetPlayer.y)
        );
      },
      { topology: 4 }
    ).compute(enemy.x, enemy.y, (x, y) => path.push({ x, y }));

    if (path.length > 1) {
      const next = path[1];
      if (next.x === targetPlayer.x && next.y === targetPlayer.y) {
        targetPlayer.hp -= 1;
        io.emit("log", {
          message: `Goblin ${index + 1} attacks ${targetPlayer.name} for 1 damage. HP: ${targetPlayer.hp}`,
          color: "red"
        });
        if (targetPlayer.hp <= 0) {
          targetPlayer.alive = false;
          io.emit("log", { message: `${targetPlayer.name} defeated.`, color: "red" });
          io.to(targetPlayer.id).emit("gameOver", { playerId: targetPlayer.id });
          const alivePlayers = Object.values(players).filter((p) => p.alive);
          if (alivePlayers.length <= 1 && restartCountdown === 0) {
            gameOver = true;
            io.emit("gameEnd", { winnerId: alivePlayers[0]?.id, winner: alivePlayers[0]?.name || null });
          }
        }
      } else {
        enemy.x = next.x;
        enemy.y = next.y;
        io.emit("log", { message: `Goblin ${index + 1} moves.`, color: "yellow" });
      }
    }
  });
}

app.get("/", (req, res) => res.sendFile(__dirname + "/index.html"));
server.listen(3000, () => console.log("Server running on http://localhost:3000"));
