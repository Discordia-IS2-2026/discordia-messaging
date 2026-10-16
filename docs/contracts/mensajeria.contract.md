# Contrato de Mensajería

- Fuente de verdad: este documento se pinnea en `discordia-docs`. Los consumidores no inventan campos.
- Repos que lo consumen: `discordia-web`, `discordia-mobile` (UI), `discordia-servers` (integración de borrado).
- Dueño: F; contrato de canales (fuente de verdad del `channel_id`) lo define D.
- Decisión de almacenamiento y justificación: ver [ADR 0002](../adr/ADR-0002-mensajeria-cassandra.md).

## Identificadores y formato

| Campo | Tipo | Notas |
| --- | --- | --- |
| `message_id`, `channel_id`, `author_id`, `user_id` | `uuid` | en JSON se serializan como string |
| `message_id` | `timeuuid` | ordena cronológicamente; `toTimestamp(message_id)` para display |
| `client_msg_id` | `uuid` | genera el cliente; clave de idempotencia en envío |
| `bucket` | `int` | `año*100+mes`; lo calcula el server, nunca el cliente |
| `cursor` | `string` | opaco, formato `"{bucket}:{messageId}"` |

## Entidad Message (wire format)

```jsonc
{
  "messageId": "9f0f...-uuid-v4",
  "channelId": "uuid",
  "authorId": "uuid",
  "content": "texto hasta 2000 chars",
  "edited": false,
  "deleted": false,
  "createdAt": "2026-09-12T15:04:05Z",
  "reactionsCount": 0,          // agregado para UI; se calcula server-side
  "mentions": ["uuid"],         // ids de usuarios mencionados, validados server-side
  "clientMsgId": "uuid"         // se devuelve para dedupe del reintento
}
```

Reglas:
- Un mensaje con `deleted=true` se entrega delgado: `authorId`, `edited`, `deleted=true`, `content=''`, `mentions=[]`, `reactionsCount=0` y su `createdAt`. Es soft delete: preserva orden y paginación.
- No se retornan campos internos (nunca `bucket` en la respuesta del body a los clientes, solo dentro del cursor).
- `content` válido: 1 a 2000 caracteres; vacío solo si el mensaje viene marcado `deleted` (los adjuntos son historia optativa de otro checkpoint).
- `mentions` es la lista de ids de usuarios mencionados **validados contra los miembros reales del servidor** (ver [Menciones](#menciones)). Es `[]` cuando no hay menciones válidas. No incluye al autor por auto-mención.

## Menciones

El `content` es texto plano sin markup (nunca HTML). Una mención es un token con la forma `@` + `<...>`:

| Mención | Token en `content` | Estado |
| --- | --- | --- |
| A un usuario | `<@userId>` | Implementada (CA1) |
| A un rol | `<@&roleId>` | Reservado (épico de roles) |
| A todo el servidor | `@everyone` | Reservado (épico de roles/permisos) |

Reglas:

- Se referencia al usuario por `userId` (no por nombre): `discordia-users` no expone un username único.
- **El cliente nunca decide a quién se menciona.** Al enviar, el server extrae los `<@userId>` del `content` y los valida contra los miembros reales del servidor de dueño del canal. Los ids que no son miembros (o no existen) **no** entran en `mentions`: quedan como texto y no notifican.
- `content` se guarda tal cual (con el token); el resultado validado viaja aparte en `Message.mentions` y en el evento `message.created`.
- La auto-mención no se incluye en `mentions` (el autor no se notifica a sí mismo).
- Los tokens reservados (`<@&roleId>`, `@everyone`) **todavía no se resuelven**: se entregan como texto y no generan notificación. El parser no debe romperse con ellos.
- **Fail-soft:** si la validación no se puede completar (p. ej. `discordia-servers` caído o timeout), el mensaje se persiste igual con `mentions: []`. Un fallo de validación nunca tumba el envío.

## Endpoints REST

Base: `/` dentro de `discordia-messaging` (enrutado por el gateway).

### Historial (US 16 — F)

```
GET /channels/{channelId}/messages?limit=50&cursor={cursor}&direction=before|after
```

- `direction=before` (default): página hacia atrás desde `cursor`. Sin `cursor` se abre en el **bucket actual** (más recientes).
- `direction=after`: resume tras reconexión; se pide con el cursor = último `message_id` recibido.
- `limit`: 1–100, default 50.
- Respuesta `200`:

```jsonc
{
  "items": [ /* Message */ ],
  "nextCursor": "timeuuid",   // message_id del item más antiguo (scroll hacia atrás)
  "prevCursor": null          // siempre null (paginación hacia adelante no se soporta)
}
```

- `403` forbidden: el usuario no es miembro del canal (check contra `discordia-servers`).
- `400` si el `limit` o el `cursor` o la `direction` no son válidos.

#### Flujo de reconexión (CA2 US16)

Este es el recipe que el cliente (frontend) debe implementar para no perder mensajes durante una desconexión breve:

1. **Al abrir el canal**: el cliente almacena el `messageId` del último mensaje recibido vía WebSocket o vía la carga inicial.
2. **Al reconectar**: tras reabrir la conexión Socket.IO y unirse a la room del canal, el cliente llama a:
   ```
   GET /channels/{channelId}/messages?direction=after&cursor={lastMessageId}
   ```
3. **Merge**: los `items` del response (orden ascendente) son los mensajes que el usuario se perdió. El cliente los agrega a su timeline, descartando cualquier duplicado por `messageId` (puede haber overlap con los primeros eventos del WebSocket tras reconectar).
4. **Actualizar cursor**: el cliente fija `lastMessageId` al `messageId` del último elemento de la respuesta.
5. **Continuar en tiempo real**: el WebSocket ahora entrega los eventos nuevos en vivo; no hay más huecos.

### Enviar mensaje (US 15 — E)

```
POST /channels/{channelId}/messages
```

```jsonc
{ "clientMsgId": "uuid", "content": "texto" }
```

- `201` → Message completo. Si el `client_msg_id` ya fue procesado → `200` con el Message original (idempotente, sin duplicar).
- `400` content inválido (vacío, > 2000 chars). `403` sin permiso de enviar en el canal.
- El cliente **no** manda `mentions`: el server las deriva del `content` y las valida (ver [Menciones](#menciones)).

### Editar mensaje (US 44 — E)

```
PATCH /channels/{channelId}/messages/{messageId}
```

```jsonc
{ "content": "nuevo texto" }
```

- `200` → Message con `edited=true`. Solo el autor. `404` si no existe, `403` si no es el autor.

### Eliminar mensaje (US 45 — E)

```
DELETE /channels/{channelId}/messages/{messageId}
```

- `204` → soft delete, se propaga `message.deleted`. Autor o moderador (permiso de gestión de mensajes validado en `discordia-servers`).

### Reacciones (US 48 — F)

```
PUT    /channels/{channelId}/messages/{messageId}/reactions/{emoji}
DELETE /channels/{channelId}/messages/{messageId}/reactions/{emoji}
```

- Toggle idempotente para el usuario autenticado: `PUT` agrega (no-op si ya existe), `DELETE` retira (no-op si no existe).
- Los conteos por mensaje se entregan en el `Message.reactionsCount` del historial; la UI pide "quién reaccionó" con:
  `GET /messages/{messageId}/reactions`.
- `403` sin permiso de reaccionar en el canal; `404` si el mensaje o canal no existen.

## Eventos de RabbitMQ

Exchange `discordia.messaging` (topic), mensajes en JSON con `eventId` para idempotencia en los consumidores.

```jsonc
// message.created (fanout WS + notificaciones)
{
  "eventId": "uuid",
  "type": "message.created",
  "channelId": "uuid", "bucket": 202609, "messageId": "timeuuid",
  "authorId": "uuid", "content": "texto", "edited": false, "deleted": false,
  "createdAt": "...", "clientMsgId": "uuid",
  "mentions": ["uuid"],   // ids de usuarios mencionados, validados server-side
  "serverId": "uuid"   // opcional: ver abajo
}
```

- `message.created` — nuevo mensaje persistido.
- `message.updated` — edit (`content`, `edited=true`). Mismos campos que `message.created`, sin `clientMsgId`.
- `message.deleted` — soft delete (`deleted=true`). Mismos campos que `message.updated`.

`mentions` viaja **solo en `message.created`**: editar o eliminar un mensaje no recalcula las menciones ni re-notifica (fuera de alcance, ver ADR-0002).

**`serverId` (opcional) en `message.created`, `message.updated` y `message.deleted`:** servidor dueño del canal. Sale del chequeo de membresía que el handler ya hace contra `discordia-servers` (`check-membership`, ver abajo); no se hace ninguna llamada extra para obtenerlo. El campo **no está presente** (no viene `null`) cuando servers no lo devuelve o no es un UUID válido (un servers sin actualizar), o con `SKIP_MEMBERSHIP_CHECK=true`. Los consumidores tienen que tolerar su ausencia.

- `reaction.added` / `reaction.removed` — `{ eventId, type, channelId, messageId, emoji, userId }`.

### Consumidos (entrada)

Este servicio consume del exchange de `discordia-servers`:

- `channel.deleted` / `server.deleted` → borrado/limpieza de las particiones del canal (ver ADR, iteración por buckets) o marcado como eliminado.
- `membership.revoked` / `membership.role_changed` → invalidación de conexiones y permisos en vivo.

Los consumidores son idempotentes: mismos `eventId` → no-op (via `idempotency_store`).

## Integración con `check-membership` (ticket transversal D–F)

Al conectar el WebSocket, el server primero valida contra el endpoint de `discordia-servers`:
`GET /internal/channels/{channelId}/membership?userId={userId}` → `200 { allowed: boolean, serverId?: "uuid" }` / `403`.

- `serverId` es opcional: si viene y es un UUID, los handlers de mensajes (enviar, editar, eliminar) lo agregan a sus eventos. Si falta o es inválido, el chequeo funciona igual que siempre (solo `allowed`).

- Esta validación aplica a la conexión (read de canales + envío). La autorización de mensajes con duplicidades (reenvío por reintento) se resuelve por `client_msg_id` en el server, no en el contrato WS.
- El contrato exacto del endpoint lo pinnea D en `discordia-docs`; acá solo se referencia su uso.

## Integración con la validación de menciones (CA1)

Para validar las menciones del `content`, el server llama a `discordia-servers`:

```
GET /internal/servers/{serverId}/mentions?userIds={csv}
→ 200 { "userIds": ["uuid", ...] }   // solo los ids que son miembros del servidor
```

- `serverId` sale del mismo chequeo de membresía que ya hace el handler de envío (`check-membership`, arriba), así que no se agrega una llamada extra para obtenerlo.
- Es un endpoint **interno** (sin identidad de usuario). Devuelve intersección: ids pedidos que son miembros reales. Un id inexistente o no-miembro se filtra.
- Es el punto de extensión para roles/`@everyone`: cuando exista el épico de roles, este endpoint expandirá `<@&roleId>` y `@everyone` al conjunto de usuarios notificados.
- **Fail-soft:** si el endpoint no responde (error/timeout), el envío sigue con `mentions: []`.