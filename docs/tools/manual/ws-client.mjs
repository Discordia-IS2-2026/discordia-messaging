/* global process, console */
// Cliente Socket.IO de prueba para verificar el fanout en tiempo real y la
// reconexión del WebSocket (US16 y US48).
//
// Uso:
//   node tools/manual/ws-client.mjs <userId> <channelId>
//
// Imprime en consola los eventos que recibe el socket:
//   message.created / message.updated / message.deleted
//   reaction.added  / reaction.removed
import { io } from "socket.io-client";

const URL = process.env.WS_URL ?? "http://localhost:4030";
const USER_ID = process.argv[2] ?? process.env.WS_USER;
const CHANNEL_ID = process.argv[3] ?? process.env.WS_CHANNEL;

if (!USER_ID || !CHANNEL_ID) {
  console.error("uso: node tools/manual/ws-client.mjs <userId> <channelId>");
  process.exit(1);
}

const socket = io(URL, {
  auth: { userId: USER_ID },
  query: { channelId: CHANNEL_ID },
});

const describe = (data) => {
  if (data instanceof Error) {
    return ` ${data.message}`;
  }
  if (data === undefined) {
    return "";
  }
  return ` ${JSON.stringify(data)}`;
};

["connect", "disconnect", "connect_error"].forEach((event) => {
  socket.on(event, (data) =>
    console.log(`[${USER_ID}] ${event}${describe(data)}`),
  );
});

[
  "message.created",
  "message.updated",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
].forEach((event) => {
  socket.on(event, (payload) =>
    console.log(`[${USER_ID}] ${event}${describe(payload)}`),
  );
});

process.on("SIGINT", () => {
  socket.close();
  process.exit(0);
});
