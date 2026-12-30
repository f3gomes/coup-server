import { createServer } from "node:http";
import express from "express";
import { Server } from "socket.io";
import { CoupGame } from "./game/coup";
import type {
  Connection,
  GameNamespace,
  GameServer,
  LobbyPlayer,
  PartyMember,
} from "./types";
import * as utilities from "./utilities/utilities";

const port = process.env.PORT || 8000;
const appUrl = process.env.APP_URL;

if (!appUrl) {
  console.warn("APP_URL is not set: browsers will block the HTTP routes (CORS)");
}

const app = express();

app.use((req, res, next) => {
  if (appUrl) res.setHeader("Access-Control-Allow-Origin", appUrl);
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS,CONNECT,TRACE"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Content-Type-Options, Accept, X-Requested-With, Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
  );
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  //  Firefox caps this at 24 hours (86400 seconds). Chromium (starting in v76) caps at 2 hours (7200 seconds). The default value is 5 seconds.
  res.setHeader("Access-Control-Max-Age", "7200");

  next();
});

const server = createServer(app);
const io: GameServer = new Server(server, {
  // Keeps the socket.io v2 behavior: accepts v2 clients and any origin
  allowEIO3: true,
  cors: { origin: true, credentials: true },
});

// Names are stored without the leading slash; null until the game starts
const namespaces: Record<string, CoupGame | null> = {};

app.get("/createNamespace", (req, res) => {
  let newNamespace = "";
  while (newNamespace === "" || newNamespace in namespaces) {
    newNamespace = utilities.generateNamespace();
  }
  const newSocket = io.of(`/${newNamespace}`);
  openSocket(newSocket, `/${newNamespace}`);
  namespaces[newNamespace] = null;
  console.log(newNamespace + " CREATED");
  res.json({ namespace: newNamespace });
});

app.get("/exists/:namespace", (req, res) => {
  const namespace = req.params.namespace;
  res.json({ exists: Object.hasOwn(namespaces, namespace) });
});

app.get("/", (req, res) => {
  res.send("<h2>Servidor iniciado, pode fechar esta aba.</h2>");
});

function openSocket(gameSocket: GameNamespace, namespace: string): void {
  let players: Connection[] = [];
  let partyMembers: PartyMember[] = [];
  let partyLeader = "";
  let started = false;
  let isClosed = false;

  const updatePartyList = () => {
    partyMembers = players
      .map((x) => ({
        name: x.player,
        socketID: x.socket_id,
        isReady: x.isReady,
      }))
      .filter((x) => x.name !== "");
    console.log(partyMembers);
    gameSocket.emit("partyUpdate", partyMembers);
  };

  /** Party members in the requested order, or null if the lists differ. */
  const getTurnOrder = (requested: LobbyPlayer[]): PartyMember[] | null => {
    if (!Array.isArray(requested)) return null;

    const ids = [...new Set(requested.map((x) => x?.socketID))];
    const order = ids.flatMap(
      (id) => partyMembers.find((x) => x.socketID === id) ?? []
    );
    return order.length === requested.length &&
      order.length === partyMembers.length
      ? order
      : null;
  };

  gameSocket.on("connection", (socket) => {
    console.log("id: " + socket.id);
    players.push({
      player: "",
      socket_id: socket.id,
      isReady: false,
    });
    console.log(`player ${players.length} has connected`);
    socket.join(socket.id);
    console.log("socket joined " + socket.id);
    const index = players.length - 1;

    // Once the leader leaves the room is closed, but the remaining sockets
    // may still send events
    socket.on("setName", (name) => {
      if (isClosed || typeof name !== "string") return;

      console.log(started);
      const { socket_id } = players[index];
      if (started) {
        gameSocket.to(socket_id).emit("joinFailed", "game_already_started");
        return;
      }
      if (players.some((x) => x.player === name)) {
        gameSocket.to(socket_id).emit("joinFailed", "name_taken");
        return;
      }
      if (partyMembers.length >= 6) {
        gameSocket.to(socket_id).emit("joinFailed", "party_full");
        return;
      }
      if (partyMembers.length === 0) {
        partyLeader = socket_id;
        players[index].isReady = true;
        gameSocket.to(socket_id).emit("leader");
        console.log("PARTY LEADER IS: " + partyLeader);
      }
      players[index].player = name;
      console.log(players[index]);
      updatePartyList();
      gameSocket.to(socket_id).emit("joinSuccess", socket_id);
    });

    socket.on("setReady", (isReady) => {
      if (isClosed) return;

      console.log(`${players[index].player} is ready`);
      players[index].isReady = isReady === true;
      updatePartyList();
      gameSocket.to(players[index].socket_id).emit("readyConfirm");
    });

    socket.on("startGameSignal", (requested) => {
      if (isClosed || started || socket.id !== partyLeader) return;

      // The leader only chooses the turn order. The list is outdated when
      // someone has joined or left in the meantime
      const order = getTurnOrder(requested);
      if (!order || order.length < 2 || !order.every((x) => x.isReady)) {
        updatePartyList();
        return;
      }

      started = true;
      gameSocket.emit("startGame");
      startGame(order, gameSocket, namespace);
    });

    socket.on("disconnect", () => {
      console.log("disconnected: " + socket.id);
      const disconnected = players.find((x) => x.socket_id === socket.id);
      if (disconnected) {
        gameSocket.emit(
          "g-addLog",
          `${JSON.stringify(disconnected.player)} desconectou`
        );
        gameSocket.emit("g-addLog", "Por favor, recrie a partida.");
        gameSocket.emit("g-addLog", "Desculpe pelo inconveniente (シ_ _)シ");
        disconnected.player = "";
        if (socket.id === partyLeader) {
          console.log("Leader has disconnected");
          gameSocket.emit("leaderDisconnect", "leader_disconnected");
          isClosed = true;
          socket.removeAllListeners();
          io._nsps.delete(namespace);
          delete namespaces[namespace.substring(1)];
          players = [];
          partyMembers = [];
        }
      }
      console.log(gameSocket.sockets.size);
      updatePartyList();
    });
  });

  // Two checks in a row, so that a room that was just created is not deleted
  // before its leader connects
  let wasEmpty = false;
  const checkEmptyInterval = setInterval(() => {
    const isEmpty = gameSocket.sockets.size === 0;
    if (!isEmpty || !wasEmpty) {
      wasEmpty = isEmpty;
    } else {
      io._nsps.delete(namespace);
      delete namespaces[namespace.substring(1)];
      clearInterval(checkEmptyInterval);
      console.log(namespace + "deleted");
    }
  }, 10000);
}

function startGame(
  players: LobbyPlayer[],
  gameSocket: GameNamespace,
  namespace: string
): void {
  const game = new CoupGame(players, gameSocket);
  namespaces[namespace.substring(1)] = game;
  game.start();
}

server.listen(port, () => {
  console.log(`listening on ${port}`);
});
