/* global process, URL, console */
// Stub local de discordia-servers para pruebas manuales.
// Implementa SOLO el endpoint de check-membership que consume este servicio:
//   GET /internal/channels/:channelId/membership?userId=:userId
// Devuelve 200 { allowed: true } para todos, excepto BLOCKED (403), que sirve
// para probar los CAs de "sin permisos" (US48 CA3).
//
// Los IDs fijos coinciden con los que ya usás en la guía manual
// (docs/manual-testing-us16-us48.md).
import { createServer } from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 4100);

// Usuarios de la guía manual.
export const ALICE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1";
export const BOB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2";

// "No miembro": responde 403.
export const BLOCKED = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9";

const STATUS_RE = /^\/internal\/channels\/([^/]+)\/membership$/;

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
  const match = req.method === "GET" ? STATUS_RE.exec(url.pathname) : null;

  const answer = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (!match) {
    answer(404, { error: { message: "not found", code: "not_found" } });
    return;
  }

  const channelId = match[1];
  const userId = url.searchParams.get("userId");
  if (userId === BLOCKED) {
    answer(403, { allowed: false });
    return;
  }

  answer(200, { allowed: true, channelId, userId });
});

server.listen(PORT, () => {
  console.log(`membership stub listening on ${PORT} (blocked: ${BLOCKED})`);
});
