# Prueba manual del backend — US16 (historial + reconexión) y US48 (reacciones)

> Guía de QA manual, sin tests automatizados. Probás el servicio `discordia-messaging`
> (HTTP + WebSocket) corriendo en local contra Cassandra, RabbitMQ y Redis.
>
> Archivos incluidos para esta prueba:
>
> - `tools/manual/membership-stub.mjs` — stub de `discordia-servers` (solo el endpoint de check-membership).
> - `tools/manual/ws-client.mjs` — cliente Socket.IO para ver la propagación en tiempo real y el rechazo por membresía.

---

## 1. Qué tiene que estar corriendo

| Pieza                        | Dónde                                      | Terminal |
| ---------------------------- | ------------------------------------------ | -------- |
| cassandra + rabbitmq + redis | docker                                     | —        |
| servicio de mensajería       | `http://localhost:4030` (health en `4031`) | 1        |
| stub de membresía            | `http://localhost:4100`                    | 2        |

> **Ojo con el 4030:** el `docker-compose.yml` trae un contenedor `service` con una
> imagen vieja que NO tiene las rutas actuales y responde `ok` en texto plano, tapando
> al servicio real. Hay que mantenerlo detenido (ver paso 2).

### 2. Arranque desde cero

```bash
# infra (sin el contenedor "service")
docker compose up -d cassandra rabbitmq redis
docker compose stop service        # la imagen vieja pisa el 4030; mantenerlo parado
npm run db:migrate                 # aplica db/schema.cql (idempotente)
```

**Terminal 1 — servicio:**

```bash
npm run dev
```

Esperado en los logs (las últimas 3 líneas):

```
"msg":"HTTP API listening"}          (port 4030)
"msg":"health server listening"}     (healthPort 4031)
"msg":"ws fanout consumer ready"}
```

**Terminal 2 — stub de membresía:**

```bash
node tools/manual/membership-stub.mjs
```

Esperado:

```
membership stub listening on 4100 (blocked: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9)
```

> Hoy ya hay un stub corriendo en el 4100 con los **mismos IDs** de esta guía, así que
> no hace falta levantarlo de nuevo. Si el 4100 estuviera ocupado por otro:
> `STUB_PORT=4101 node tools/manual/membership-stub.mjs` y apuntar `SERVERS_SERVICE_URL`
> en `.env` a ese puerto (después reiniciar el `npm run dev`).

**Verificación rápida:**

```bash
curl -s http://localhost:4031/livez
```

Salida:

```json
{ "status": "ok" }
```

---

## 3. IDs fijos de la guía

| Rol                       | UUID                                   |
| ------------------------- | -------------------------------------- |
| Canal (nuevo por corrida) | `$(uuidgen)`                           |
| Alice — miembro           | `aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1` |
| Bob — miembro             | `aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2` |
| Outsider — NO miembro     | `aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9` |

Definí estas variables en la terminal (repetirlas si abrís otra):

```bash
CHANNEL=$(uuidgen)           # canal limpio cada corrida
RUN=$(uuidgen | cut -c1-8)   # sufijo único para clientMsgId (evita replays, ver abajo)
ALICE=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1
BOB=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2
OUTSIDER=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9
BASE=http://localhost:4030
EMOJI=%F0%9F%91%8D   # 👍 URL-encoded (curl sin flags extra)
```

> Notas: `channelId` debe ser UUID (si no, 400). El emoji va **encoded** en la URL.
> Entre comillas simples para que zsh no interprete `?` ni `&`.
>
> **Trapa del `clientMsgId`:** `sendMessage` es idempotente por `clientMsgId` (store con
> TTL de 24h). Si reusás un `clientMsgId` ya usado hoy, el POST **no crea un mensaje**:
> responde **200** con el mensaje guardado (replay) e **ignora el canal de la URL** (te
> devuelve uno de otro canal). Por eso cada corrida usa `$RUN-$i` (y un `CHANNEL` nuevo).
> En las respuestas del seed, **201 = mensaje nuevo** · **200 = replay (mal, repetí con
> `RUN` nuevo)**.

---

## 4. Sembrar mensajes

```bash
for i in 1 2 3 4; do
  curl -s -w ' <- HTTP %{http_code}\n' -X POST -H "x-user-id: $ALICE" -H 'Content-Type: application/json' \
    -d "{\"clientMsgId\":\"$RUN-$i\",\"content\":\"mensaje $i\"}" \
    "$BASE/channels/$CHANNEL/messages"
done
```

Cada POST responde **201** (mensaje nuevo) con el mensaje completo, por ejemplo:

```json
{"messageId":"2f029bf1-b21a-11f1-a1a8-b456a1371d3d","channelId":"...","authorId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1","content":"mensaje 1","edited":false,"deleted":false,"createdAt":"2026-09-16T22:01:35.279Z","reactionsCount":0,"clientMsgId":"<RUN>-1"} <- HTTP 201
```

> `clientMsgId` aparece solo en la respuesta de envío (dedupe del cliente); el historial
> no lo devuelve.
>
> Si alguno sale **`HTTP 200`** en lugar de **201**, es un **replay idempotente**: ese
> `clientMsgId` ya se usó hoy (TTL 24h) y trae un mensaje de OTRO canal/corrida. Repetí
> todo con un `RUN` y un `CHANNEL` nuevos.

---

## 5. US16 — Historial y reconexión

### 5.1 CA1: carga del historial con paginación (+ CA3: orden cronológico)

**Página 1 — los mensajes más recientes:**

```bash
curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=2"
```

Esperado: **200**, los 2 más nuevos, en orden ascendente, `nextCursor` = el más viejo de la página (el del "mensaje 3"):

```json
{
  "items": [
    {
      "messageId": "2f178383-...",
      "channelId": "...",
      "authorId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1",
      "content": "mensaje 3",
      "edited": false,
      "deleted": false,
      "createdAt": "...",
      "reactionsCount": 0
    },
    { "messageId": "2f1a42a4-...", "content": "mensaje 4", "createdAt": "..." }
  ],
  "nextCursor": "2f178383-...",
  "prevCursor": null
}
```

**Página 2 — mensajes anteriores (paginación):**

```bash
CURSOR=$(curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=2" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["nextCursor"])')
curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=2&cursor=$CURSOR&direction=before"
```

Esperado: **200** con `["mensaje 1", "mensaje 2"]` ascendentes, **sin repetir** los de la página 1. Uniendo página 1 + página 2 queda el historial completo: `mensaje 1, 2, 3, 4`.

**Verificación automática del orden (CA3):**

```bash
curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=100" \
  | python3 -c 'import sys,json; d=json.load(sys.stdin)["items"]; ids=[m["messageId"] for m in d]; print("orden cronologico OK:", ids==sorted(ids), "| total:", len(d))'
```

Esperado:

```
orden cronologico OK: True | total: 4
```

**Validaciones de errores (400):**

```bash
curl -s -o /dev/null -w 'limit=101 -> %{http_code}\n' -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=101"
curl -s -o /dev/null -w 'direction=mal -> %{http_code}\n' -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?direction=sideways"
curl -s -o /dev/null -w 'cursor invalido -> %{http_code}\n' -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?cursor=no-es-uuid"
```

Esperado: los tres `400` (códigos `invalid_limit`, `invalid_direction`, `invalid_cursor`).

### 5.2 CA2: reconexión sin pérdida de mensajes

Simula: el usuario tenía el canal abierto, se desconecta un rato y al volver pide lo que se perdió.

```bash
# 1) último mensaje recibido antes de la desconexión
LAST=$(curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=100" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["items"][-1]["messageId"])')
echo "ultimo recibido (cursor de resume)=$LAST"
```

Esperado: el `messageId` del "mensaje 4".

```bash
# 2) mientras viene "desconectado", llegan mensajes nuevos
for i in 5 6; do
  curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X POST -H "x-user-id: $ALICE" -H 'Content-Type: application/json' \
    -d "{\"clientMsgId\":\"$RUN-$i\",\"content\":\"mensaje $i\"}" \
    "$BASE/channels/$CHANNEL/messages"
done

# 3) al reconectar, pide el hueco entre lo último conocido y ahora
curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?direction=after&cursor=$LAST" \
  | python3 -c 'import sys,json;print([m["content"] for m in json.load(sys.stdin)["items"]])'
```

Esperado:

```
['mensaje 5', 'mensaje 6']
```

Con `nextCursor: null` y `prevCursor: null` — **exactamente los mensajes enviados durante la desconexión**, sin duplicados con lo ya recibido.

Extra: `direction=after` sin cursor debe dar **400** (`invalid_cursor`):

```bash
curl -s -o /dev/null -w 'after sin cursor -> %{http_code}\n' -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?direction=after"
```

---

## 6. US48 — Reacciones

### 6.0 WS en vivo (necesario para ver "en tiempo real")

**Terminal 3:** `node tools/manual/ws-client.mjs "$ALICE" "$CHANNEL"`
**Terminal 4:** `node tools/manual/ws-client.mjs "$BOB" "$CHANNEL"`

> **Regla de oro de `$CHANNEL`:** el sender (los curls de reacción/mensaje) y **todos**
> los ws-client tienen que usar el **mismo** `$CHANNEL`, porque los eventos se emiten a la
> room del canal que aparece en el curl y el socket entra a la room de SU `$CHANNEL`.
> Si en el terminal del ws-client corrés `CHANNEL=$(uuidgen)` nuevo (distinto al del
> sender), el ws-client imprime `connect` pero **nunca imprime eventos** — en los logs del
> servicio vas a ver `ws-fanout: event emitted to room "<canal del sender>"` y nadie escucha
> esa room. Copiá el `$CHANNEL` del sender (verificá con `echo $CHANNEL`) en cada terminal
> de ws-client y relanzalo con `Ctrl+C` si hace falta.

Esperado en cada una:

```
[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1] connect
[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2] connect
```

Guardá el ID de un mensaje al que reaccionar (el más reciente):

```bash
MID=$(curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=100" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["items"][-1]["messageId"])')
echo "MID=$MID"
```

> Si corriste 5.2, es el "mensaje 6"; si no, el "mensaje 4". Da igual para el test.

### 6.1 CA1: reacción exitosa y en tiempo real

```bash
curl -s -o /dev/null -w 'PUT alice (1ra vez) -> %{http_code}\n' \
  -X PUT -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
```

Esperado: `PUT alice (1ra vez) -> 201`

En las Terminales 3 y 4 aparece el evento **de otro usuario también** (tiempo real a todos):

```
[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1] reaction.added {"eventId":"<uuid>","type":"reaction.added","channelId":"<canal>","messageId":"<MID>","userId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1","emoji":"👍"}
[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2] reaction.added {"eventId":"<uuid>","type":"reaction.added","channelId":"<canal>","messageId":"<MID>","userId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1","emoji":"👍"}
```

**Quién reaccionó:**

```bash
curl -s -H "x-user-id: $ALICE" "$BASE/messages/$MID/reactions"
```

Esperado:

```json
{
  "channelId": "<canal>",
  "reactions": [
    {
      "emoji": "👍",
      "count": 1,
      "userIds": ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1"]
    }
  ]
}
```

**El conteo también viaja en el historial:**

```bash
curl -s -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages?limit=100" \
  | python3 -c 'import sys,json;[print(m["content"],"reactionsCount=",m["reactionsCount"]) for m in json.load(sys.stdin)["items"]]'
```

Esperado: el último mensaje con `reactionsCount= 1`.

**Bob reacciona al mismo emoji:**

```bash
curl -s -o /dev/null -w 'PUT bob -> %{http_code}\n' \
  -X PUT -H "x-user-id: $BOB" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
curl -s -H "x-user-id: $ALICE" "$BASE/messages/$MID/reactions" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin))'
```

Esperado: `201` y `reactions: [{'emoji': '👍', 'count': 2, 'userIds': [alice, bob]}]`.

### 6.2 CA2: quitar la reacción propia (toggle)

```bash
# repetir el mismo PUT: no-op idempotente
curl -s -o /dev/null -w 'PUT alice otra vez -> %{http_code}\n' \
  -X PUT -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
```

Esperado: `200`. El `count` **sigue en 2** y **NO** aparece una línea nueva en las terminales de WS (no se emite evento).

```bash
# alice se quita su reacción
curl -s -o /dev/null -w 'DELETE alice -> %{http_code}\n' \
  -X DELETE -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
```

Esperado: `204`. En las terminales 3 y 4:

```
... reaction.removed {"eventId":"<uuid>","type":"reaction.removed","channelId":"<canal>","messageId":"<MID>","userId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1","emoji":"👍"}
```

Y en el GET: `count: 1`, `userIds: [bob]` (solo la de Bob).

```bash
# borrar lo que ya no existe: de nuevo 204, no-op, count sigue en 1
curl -s -o /dev/null -w 'DELETE alice otra vez -> %{http_code}\n' \
  -X DELETE -H "x-user-id: $ALICE" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
# bob también se la quita -> queda vacío
curl -s -o /dev/null -w 'DELETE bob -> %{http_code}\n' \
  -X DELETE -H "x-user-id: $BOB" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
curl -s -H "x-user-id: $ALICE" "$BASE/messages/$MID/reactions"
```

Esperado: `204`, `204`, y `{"channelId":"<canal>","reactions":[]}`.

### 6.3 CA3: sin permiso (el stub responde 403 para el outsider)

```bash
curl -s -o /dev/null -w 'PUT outsider -> %{http_code}\n' \
  -X PUT -H "x-user-id: $OUTSIDER" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
curl -s -o /dev/null -w 'DELETE outsider -> %{http_code}\n' \
  -X DELETE -H "x-user-id: $OUTSIDER" "$BASE/channels/$CHANNEL/messages/$MID/reactions/$EMOJI"
curl -s -o /dev/null -w 'GET reactions outsider -> %{http_code}\n' -H "x-user-id: $OUTSIDER" "$BASE/messages/$MID/reactions"
curl -s -o /dev/null -w 'GET history outsider -> %{http_code}\n' -H "x-user-id: $OUTSIDER" "$BASE/channels/$CHANNEL/messages?limit=5"
```

Esperado: los cuatro `403` con `{"error":{"code":"forbidden",...}}`.

**El WebSocket tampoco entra (rechazo en el handshake):**

```bash
node tools/manual/ws-client.mjs "$OUTSIDER" "$CHANNEL"
```

Esperado (y nunca imprime `connect`):

```
[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9] connect_error user aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee9 does not have access to channel <canal>
```

**Variante: mensaje inexistente → 404:**

```bash
curl -s -o /dev/null -w 'PUT mensaje inexistente -> %{http_code}\n' \
  -X PUT -H "x-user-id: $ALICE" \
  "$BASE/channels/$CHANNEL/messages/00000000-0000-1000-8000-000000000000/reactions/$EMOJI"
```

Esperado: `404` → `{"error":{"code":"not_found",...}}`.

---

## 7. Matriz resumen

| Criterio                                | Comando clave                                                    | Resultado esperado                                              |
| --------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| US16 CA1 — paginación                   | `GET ...messages?limit=2` y luego `&cursor=...&direction=before` | 200; páginas sin repetidos; unidas = historial                  |
| US16 CA2 — no perder mensajes           | `GET ...messages?direction=after&cursor=$LAST`                   | 200 solo con lo enviado durante la desconexión                  |
| US16 CA3 — orden cronológico            | verificación con python `ids==sorted(ids)`                       | `True`                                                          |
| US48 CA1 — reacción exitosa + real time | `PUT .../reactions/👍` y `ws-client` en 2 terminales             | 201; `reaction.added` en ambos; `count` sube                    |
| US48 CA2 — quitar propia                | `PUT` repetido / `DELETE`                                        | PUT repetido 200 (no-op), DELETE 204, evento `reaction.removed` |
| US48 CA3 — sin permisos                 | requests con `$OUTSIDER`                                         | 403 en todos; WS `connect_error`                                |

## 8. Limpiar / repetir

- Apagar el servicio: `Ctrl+C` en la terminal del `npm run dev`.
- Bajar la infra: `docker compose stop cassandra rabbitmq redis`.
- Si un canal quedó con datos y querés empezar limpio, **no hace falta borrar Cassandra**:
  corré otra vez `CHANNEL=$(uuidgen)` (Ese es el motivo del `uuidgen` arriba).
- Si en algún momento corrés `docker compose up -d` a secas, volvé a `docker compose stop service`
  (la imagen vieja del contenedor `service` va a tapar el 4030).
