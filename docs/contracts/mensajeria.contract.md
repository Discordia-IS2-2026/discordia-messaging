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
  "byModerator": true,          // solo en el historial, si lo eliminó alguien que no es el autor; si no, ausente
  "createdAt": "2026-09-12T15:04:05Z",
  "reactionsCount": 0,          // agregado para UI; se calcula server-side
  "mentions": ["uuid"],         // ids de usuarios mencionados, validados server-side
  "mentionedRoles": ["uuid"],   // ids de roles mencionados (<@&roleId>), validados server-side
  "mentionsEveryone": false,    // @everyone validado server-side (CA3)
  "replyTo": null,              // cita del mensaje al que responde (ver Responder mensajes)
  "poll": { ... },              // solo si el mensaje es una encuesta (ver Encuestas)
  "attachments": [],            // archivos adjuntos (ver Adjuntos)
  "pinned": false,              // fijado en el canal (ver Mensajes fijados); solo en el historial
  "system": { ... },            // solo en avisos del sistema (ver Mensajes fijados)
  "forwarded": { "source": ... }, // solo en mensajes reenviados (ver Reenviar)
  "embeds": [ ... ],            // vistas previas de los links (ver Vista previa de links); ausente si no hay
  "clientMsgId": "uuid"         // se devuelve para dedupe del reintento
}
```

Reglas:
- Un mensaje con `deleted=true` se entrega delgado: `authorId`, `edited`, `deleted=true`, `content=''`, `mentions=[]`, `mentionedRoles=[]`, `mentionsEveryone=false`, `replyTo=null`, `poll=null`, `reactionsCount=0` y su `createdAt`. Es soft delete: preserva orden y paginación.
- Un mensaje con `deleted=true` se entrega delgado: `authorId`, `edited`, `deleted=true`, `content=''`, `mentions=[]`, `mentionedRoles=[]`, `mentionsEveryone=false`, `replyTo=null`, `attachments=[]`, `reactionsCount=0` y su `createdAt`. Es soft delete: preserva orden y paginación.
- No se retornan campos internos (nunca `bucket` en la respuesta del body a los clientes, solo dentro del cursor).
- `content` válido: 0 a 2000 caracteres. Vacío solo si el mensaje tiene al menos un adjunto, o si viene marcado `deleted`.
- `mentions` es la lista de ids de usuarios mencionados **validados contra los miembros reales del servidor** (ver [Menciones](#menciones)). Es `[]` cuando no hay menciones válidas. No incluye al autor por auto-mención.
- `mentionedRoles` son los ids de roles **aceptados** (`<@&roleId>`): existen en el servidor y el autor podía mencionarlos al enviar. Es `[]` si no hay roles válidos. Es la lista que el cliente usa para renderizar el chip del rol; `mentions` ya incluye a los miembros expandidos de esos roles.
- `mentionsEveryone` indica que el autor podía mencionar a todo el servidor y usó `@everyone` (CA3). `mentions` ya incluye a todos los miembros expandidos. Es la señal que el cliente usa para renderizar el chip `@everyone`; un intento sin permiso queda como texto y vale `false`.

## Menciones

El `content` es texto plano sin markup (nunca HTML). Una mención es un token con la forma `@` + `<...>`:

| Mención | Token en `content` | Estado |
| --- | --- | --- |
| A un usuario | `<@userId>` | Implementada (CA1) |
| A un rol | `<@&roleId>` | Implementada (CA2) |
| A todo el servidor | `@everyone` | Implementada (CA3) |

Reglas:

- Se referencia al usuario por `userId` (no por nombre): `discordia-users` no expone un username único.
- **El cliente nunca decide a quién se menciona.** Al enviar, el server extrae los `<@userId>` y `<@&roleId>` del `content` y los valida contra `discordia-servers`. Los ids inválidos (no miembros, roles ajenos o sin permiso) **no** entran en `mentions`/`mentionedRoles`: quedan como texto y no notifican.
- `content` se guarda tal cual (con el token); el resultado validado viaja aparte en `Message.mentions`, `Message.mentionedRoles`, `Message.mentionsEveryone` y en el evento `message.created`.
- La auto-mención no se incluye en `mentions` (el autor no se notifica a sí mismo). Un rol que solo contiene al autor tampoco lo notifica, porque Notifications excluye al autor al proyectar.
- **Roles (CA2):** el token `<@&roleId>` se resuelve solo si el rol pertenece al servidor y el **autor del mensaje** tiene el permiso `MENTION_ROLES`. Ese permiso lo tiene todo miembro por defecto (`Server.defaultPermissions` en `discordia-servers`) y un moderador puede quitarlo; también se puede conceder por rol. Si el autor no puede mencionar roles, el token queda como texto plano (fail-soft, el envío no falla). Un rol aceptado se **expande a sus miembros**: sus ids se suman a `mentions` (así se resaltan y se notifican con el mismo mecanismo que CA1) y el id del rol viaja en `mentionedRoles` para renderizar el chip.
- Para evaluar el permiso, Messaging manda el autor en el header `x-user-id` al endpoint interno de resolución. El endpoint devuelve los roles aceptados; Messaging descarta cualquier rol que no haya pedido.
- **Todo el servidor (CA3):** `@everyone` se detecta como palabra completa (case-insensitive; no matchea `foo@everyone`). Se resuelve solo si el **autor** tiene `MENTION_EVERYONE` (opt-in: owner/`ADMINISTRATOR` o un rol que lo conceda). Aceptado, Servers expande a todos los miembros del servidor en `mentions` y Messaging persiste `mentionsEveryone: true` para el chip. Sin permiso, el token queda como texto plano y `mentionsEveryone: false`; el envío no falla.
- **Fail-soft:** si la validación no se puede completar (p. ej. `discordia-servers` caído o timeout), el mensaje se persiste igual con `mentions: []` y `mentionedRoles: []`. Un fallo de validación nunca tumba el envío.

## Responder mensajes

Un mensaje de canal puede responder a otro **del mismo canal** (como "Responder" en Discord). Solo canales: los mensajes directos no tienen respuestas.

```jsonc
// Message.replyTo: null si no es una respuesta
{
  "messageId": "timeuuid",   // el mensaje citado
  "authorId": "uuid",        // null solo si el original ya no existe (purgado)
  "content": "extracto",     // hasta 200 caracteres (+ "…"); '' si el original está borrado
  "mentions": ["uuid"],      // menciones del original, para mostrar @Nombre en el extracto
  "deleted": false           // true si el original se borró: el cliente muestra "Mensaje original eliminado"
}
```

- Se guarda solo el id (`messages_by_channel.reply_to_message_id`) y la cita **se resuelve al leer** (historial, `around`, editar, replay idempotente). Así refleja ediciones y borrados del original.
- En `message.created` viaja la cita resuelta al enviar. Si después el original cambia, el cliente puede preferir su copia local del original si la tiene cargada.
- **Mención al autor (`mentionReplied`, default `true`):** el autor del original se suma a `mentions` y pasa por la misma validación que una mención escrita ([Menciones](#menciones)): tiene que seguir siendo miembro. Responderse a uno mismo no se auto-menciona. Con `mentionReplied: false` la respuesta no notifica al autor del original.

## Encuestas

Un mensaje de canal puede ser una encuesta (como en Discord). Solo canales: los mensajes directos no tienen encuestas.

```jsonc
// Message.poll: ausente si el mensaje no es una encuesta; null si se borró
{
  "question": "¿Qué comemos?",
  "answers": [
    { "answerId": 1, "text": "Pizza", "emoji": "🍕", "voterIds": ["uuid"] },
    { "answerId": 2, "text": "Empanadas", "emoji": null, "voterIds": [] }
  ],
  "allowMultiselect": false,
  "expiresAt": "2026-11-23T12:00:00.000Z",
  "endedAt": null   // cuándo terminó: la terminó el autor, o venció (= expiresAt); null si sigue abierta
}
```

- **Crear:** `POST /channels/{channelId}/messages` con `poll` en vez de `content`:
  `{ "clientMsgId", "poll": { "question", "answers": [{ "text", "emoji"? }], "allowMultiselect"?, "durationHours"? } }`.
  - `question` 1 a 300 caracteres; de 2 a 10 `answers` de 1 a 55 caracteres, con `emoji` opcional.
  - `allowMultiselect` default `false`. `durationHours` es 1, 4, 8, 24 (default), 72, 168 o 336.
  - Mismos permisos que un mensaje (`SEND_MESSAGES`, aislamiento) y filtro de palabras sobre la pregunta y las respuestas.
  - `content` del mensaje es la pregunta: así la ven la búsqueda, las notificaciones y los clientes viejos. Una encuesta no menciona a nadie y no puede ser una respuesta.
  - `400` `invalid_poll` si no cumple lo anterior.
- **No se edita:** `PATCH` de una encuesta responde `400` `poll_not_editable`. Se puede borrar como cualquier mensaje.
- **Votar:** `PUT /channels/{channelId}/messages/{messageId}/poll/votes` con `{ "answerIds": [1] }` reemplaza el voto del usuario (repetir el mismo voto no cambia nada). Con `allowMultiselect: false` va una sola respuesta.
- **Quitar el voto:** `DELETE /channels/{channelId}/messages/{messageId}/poll/votes`.
- **Terminar:** `POST /channels/{channelId}/messages/{messageId}/poll/end`, solo el autor (`403` si no). Desde ahí `endedAt` es ese momento.
- Votar, quitar el voto y terminar responden `200` `{ channelId, messageId, poll }` y publican `poll.updated`. Requieren ser miembro del canal; votar y terminar no se permiten aislado (`403` `member_timed_out`), quitar el voto sí.
- `409` `poll_ended` si la encuesta ya terminó; `400` `invalid_answers` si `answerIds` no son respuestas de la encuesta; `404` si el mensaje no es una encuesta, está borrado o es de otro canal.
- Se guarda en `polls_by_message` y `poll_votes_by_message`; `messages_by_channel.has_poll` marca los mensajes que la tienen (migración 0005).
## Mensajes fijados

Como en Discord, un canal (o hilo) puede tener hasta **50** mensajes fijados.
Se guardan en `pins_by_channel` (una partición por canal).

```jsonc
// PinnedMessage
{
  "messageId": "uuid-v1",
  "pinnedBy": "uuid",            // quién lo fijó
  "pinnedAt": "ISO-8601",
  "message": { ... }             // Message completo (nunca borrado)
}
```

- **Listar:** `GET /channels/{channelId}/pins` → `200 { channelId, items: PinnedMessage[] }`,
  del fijado más reciente al más viejo. Basta con ser miembro del canal. Los fijados
  cuyo mensaje ya no existe o está borrado no se devuelven.
- **Fijar:** `PUT /channels/{channelId}/pins/{messageId}` → `201 { channelId, messageId, pinnedBy, pinnedAt, message }`
  y publica `message.pinned`. Si ya estaba fijado responde `200` con el fijado original
  (quién y cuándo) y no publica nada. Se puede fijar el mensaje de cualquier autor.
- **Desfijar:** `DELETE /channels/{channelId}/pins/{messageId}` → `204` (también si no
  estaba fijado); si estaba, publica `message.unpinned`.
- Fijar y desfijar exigen `PIN_MESSAGES` en los permisos efectivos que devuelve
  `check-membership` (owner/`ADMINISTRATOR` siempre; el resto por default, rol u
  override del canal): sin él `403` `missing_permission`; aislado, `403`
  `member_timed_out` con `until`.
- `404` `not_found` si el mensaje no es de ese canal o está borrado; `409`
  `pin_limit_reached` si el canal ya tiene 50; `400` `invalid_message_id` si el id no
  es un timeuuid.
- Borrar un mensaje fijado lo desfija y publica `message.unpinned` (con `userId` =
  quien lo borró). `channel.deleted` borra todos los fijados del canal.
- El historial marca `pinned: true` en los mensajes fijados (ver Entidad Message).
- **Aviso del sistema:** fijar (no repetir un fijado) agrega al canal un mensaje
  `{ content: '', authorId: <quien fijó>, system: { type: 'pin', pinnedMessageId } }`,
  que los clientes muestran como "X fijó un mensaje en este canal". Va en el historial
  como cualquier mensaje y en `message.pinned` (`systemMessage`, también en la
  respuesta del `PUT`; `null` si no se pudo crear), pero no publica `message.created`:
  no notifica, no cuenta como actividad y no se indexa para la búsqueda. Queda aunque
  se desfije. Su autor lo puede borrar (`DELETE` del mensaje, como siempre); un aviso
  borrado conserva `system` para que el cliente lo oculte. No se edita (`400`
  `system_message_not_editable`) ni se fija (`400` `system_message_not_pinnable`).
  Columnas `system_type` y `system_ref` (migración 0006).

## Adjuntos

Un mensaje (de canal o directo) puede llevar hasta **10** archivos. El archivo lo guarda `discordia-media`; messaging guarda solo la referencia.

```jsonc
// Message.attachments: [] si no tiene
[
  {
    "url": "https://<media>/discordia-media/attachment/<uuid>.png", // lectura pública
    "name": "foto.png",            // nombre original (saneado, 1 a 255 chars)
    "contentType": "image/png",    // tipo real según el storage
    "sizeBytes": 2048              // tamaño real según el storage
  }
]
```

Flujo del cliente:

1. `POST /media/presign` con `purpose: "attachment"`, `content_type` y `size_bytes`. Media rechaza con `422` un formato o un tamaño no permitidos. El tamaño queda firmado en la URL: un `PUT` de otro tamaño falla.
2. `PUT` del archivo a `upload_url`.
3. Enviar el mensaje con `attachments: [{ "url": <public_url>, "name": <nombre del archivo> }]`.

Reglas (las mismas de media para `attachment`):

- Formatos: imágenes JPG, PNG, WebP y GIF, PDF, texto (TXT), ZIP, Word (DOCX), Excel (XLSX) y videos MP4, WebM y MOV (`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`, `application/zip`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `video/mp4`, `video/webm`, `video/quicktime`).
- Tamaño: hasta **10 MB** por archivo, o **50 MB** si el usuario tiene Premium. El plan lo aplica `discordia-media` al firmar la subida (consulta a Billing y firma el `Content-Length`); messaging verifica el tamaño real contra el tope de 50 MB.
- **El cliente no decide el tipo ni el tamaño.** Messaging le pide a media (`GET /media/objects/{key}`) los datos reales del archivo y valida con esos. El envío falla si el archivo no se subió.
- La `url` tiene que estar bajo `MEDIA_PUBLIC_BASE_URL/attachment/` con una key generada por media. No se aceptan URLs externas ni de otros purposes (avatares, íconos). Tampoco el mismo archivo dos veces.
- Los adjuntos se validan **después** del permiso del canal (o de la conversación): sin acceso no se revela si un archivo existe.
- Editar no cambia los adjuntos. El texto editado sigue siendo de 1 a 2000 caracteres.
- Eliminar el mensaje devuelve `attachments: []` y borra sus archivos en media (best effort). Borrar un canal también borra los archivos de sus mensajes.

Errores al enviar (canal y DM):

| Status | `code` | Cuándo |
| --- | --- | --- |
| `400` | `invalid_attachments` | `attachments` no es un array, más de 10, `url` que no es de media, nombre vacío o demasiado largo, archivo repetido |
| `400` | `attachment_not_found` | el archivo no se subió (o la URL prefirmada venció sin subir) |
| `422` | `unsupported_attachment_type` | **CA2**: el formato real no está permitido. El mensaje nombra el archivo y los formatos aceptados |
| `422` | `attachment_too_large` | **CA3**: el archivo real supera los 50 MB (el tope Premium; el límite de 10 MB para quien no es Premium lo rechaza media al pedir la subida). El mensaje nombra el archivo y el máximo |
| `503` | `media_unavailable` / `attachments_unavailable` | media no responde, o messaging no tiene `MEDIA_PUBLIC_BASE_URL` |

En los `4xx` no se persiste nada ni se publica ningún evento.

## GIFs

Los GIFs salen de **GIPHY**. El archivo no se copia a media: se sirve desde la CDN de GIPHY, como piden sus términos. La API key la tiene solo messaging (`GIPHY_API_KEY`), nunca el cliente.

### Buscar (picker)

```
GET /gifs/trending?limit=24&offset=0
GET /gifs/search?q=gato&limit=24&offset=0
```

Requieren `Authorization: Bearer <access token>`. `q` tiene de 1 a 50 caracteres, `limit` va de 1 a 50 (default 24) y `offset` de 0 a 4999 (default 0). El rating máximo (`GIPHY_RATING`, default `pg-13`) y el idioma (`GIPHY_LANG`, default `es`) los fija el servidor.

```jsonc
{
  "results": [
    {
      "id": "3o7TKSjRrfIPjeiVyM",   // lo que se manda al enviar
      "title": "Dancing Cat GIF",
      "url": "https://media2.giphy.com/.../giphy.mp4",       // MP4 original (en el mensaje)
      "previewUrl": "https://media2.giphy.com/.../200.mp4",  // MP4 de 200 px de alto (grilla)
      "stillUrl": "https://media2.giphy.com/.../giphy_s.gif", // cuadro fijo
      "gifUrl": "https://media2.giphy.com/.../200.gif",       // GIF animado de 200 px (mobile)
      "previewGifUrl": "https://media2.giphy.com/.../100.gif", // GIF de 100 px (grilla de mobile)
      "width": 480,
      "height": 270,
      "sizeBytes": 123456
    }
  ],
  "next": 24   // offset de la página siguiente, o null
}
```

En la web los GIFs se muestran como `<video autoplay loop muted playsinline>` con el MP4. Mobile usa `gifUrl` / `previewGifUrl` con `Image`. El picker tiene que mostrar el atributo "Powered by GIPHY".

| Status | `code` | Cuándo |
| --- | --- | --- |
| `400` | `invalid_query` | `q`, `limit` u `offset` fuera de rango, o repetidos |
| `401` | `unauthorized` | sin token o token revocado |
| `503` | `gifs_unavailable` | messaging no tiene `GIPHY_API_KEY` |
| `503` | `giphy_unavailable` | GIPHY no responde, rechaza la key o se agotó la cuota |

### Enviar

Canal y DM aceptan `"gif": { "id": "<id de GIPHY>" }` en lugar de `attachments`. El `content` es opcional (puede ser `""`).

- **El cliente solo manda el id.** Messaging pide el GIF a GIPHY (`GET /v1/gifs/{id}`) y toma de ahí las URLs y las medidas. No se aceptan URLs del cliente.
- Un GIF por mensaje. No se puede combinar con `attachments` ni con `poll`.
- Se valida **después** del permiso del canal (o del destinatario), como los adjuntos.
- Un GIF cuyo rating supere `GIPHY_RATING` se rechaza aunque el id exista (la búsqueda filtra por rating, el GET por id no).

El GIF se guarda y se entrega como un **adjunto más** en `attachments`, con `kind: "gif"`. No hay columnas ni eventos nuevos: viaja en el historial, en `message.created` (WS y RabbitMQ) y en los DMs igual que cualquier adjunto. Un cliente que no conoce `kind` lo muestra como un video MP4.

```jsonc
// Message.attachments de un mensaje con GIF
[
  {
    "kind": "gif",
    "provider": "giphy",
    "providerId": "3o7TKSjRrfIPjeiVyM",
    "url": "https://media2.giphy.com/.../giphy.mp4",
    "name": "Dancing Cat GIF",         // título de GIPHY ("GIF" si no tiene)
    "contentType": "video/mp4",
    "sizeBytes": 123456,
    "stillUrl": "https://media2.giphy.com/.../giphy_s.gif",
    "gifUrl": "https://media2.giphy.com/.../200.gif", // mobile: el Image de React Native anima GIFs, no MP4
    "width": 480,
    "height": 270
  }
]
```

Eliminar el mensaje devuelve `attachments: []` y no llama a media: el archivo es de GIPHY.

| Status | `code` | Cuándo |
| --- | --- | --- |
| `400` | `invalid_gif` | `gif` no es un objeto, el `id` no tiene forma de id de GIPHY, o viene junto con `attachments` |
| `400` | `invalid_poll` | `gif` junto con `poll` |
| `400` | `gif_not_found` | GIPHY no tiene ese id, o supera el rating |
| `503` | `gifs_unavailable` / `giphy_unavailable` | igual que en la búsqueda |

## Emojis personalizados

Los emojis de un servidor los guarda `discordia-servers` (`ServerEmoji`; ver
`servers-api.md`, "Emojis personalizados de un servidor"). En el texto de un
mensaje y como `{emoji}` de una reacción viajan con el formato de Discord:

- `<:nombre:id>` estático, `<a:nombre:id>` animado (GIF).
- `nombre`: 2 a 32 letras sin tildes, números o `_`; `id`: UUID.
- El token más largo mide 73 caracteres: el límite de `{emoji}` en las
  reacciones pasó de 64 a **80**.

Al **enviar** o **editar** un mensaje (canal o directo), si el texto trae algún
token, messaging llama a `GET /internal/emojis?ids={csv}&userId={autor}` en
servers, que devuelve solo los que el autor puede usar ahora (activos, de un
servidor no suspendido del que es miembro). Después:

- Los utilizables se reescriben con su nombre y marca de animado reales.
- Los demás (eliminados, de servidores ajenos, inexistentes) quedan como texto
  `:nombre:`. El mensaje **se envía igual**: CA3 de la US pide que no estén
  disponibles para mensajes nuevos, no que se rechace el mensaje.
- Los mensajes ya guardados no se tocan: el contenido histórico conserva el
  token y los clientes lo dibujan con `GET /servers/emojis?ids=` (incluye los
  eliminados).

Al **reaccionar** (`PUT .../reactions/{emoji}`, canal o directo) con un token,
messaging hace la misma consulta. Si el emoji no está disponible para el
usuario, o el token no coincide exactamente (otro nombre, otra marca de
animado), responde **`422 unknown_emoji`** y no guarda nada. Quitar una
reacción (`DELETE`) no consulta: se puede quitar una reacción con un emoji ya
eliminado. Un emoji Unicode nunca llama a servers.

Si servers no responde: **`503 emoji_lookup_unavailable`** (falla cerrado, no
se guarda nada). Con `SKIP_MEMBERSHIP_CHECK=true` (dev sin servers) todos los
tokens quedan como texto.

Fuera de alcance: las reglas de Premium (animados y emojis de otros servidores
sin Premium) son solo UX en el cliente; messaging no consulta billing.

## Reenviar

Como en Discord: se elige un mensaje y se manda a otro canal o chat privado. El
mensaje nuevo es una **copia** (texto y adjuntos) con la marca `forwarded`. El
original sigue igual; editar o borrar uno no cambia al otro.

### Enviar

Canal (`POST /channels/{channelId}/messages`) y DM (`POST /direct-messages`,
`POST /direct-conversations/{id}/messages`) aceptan `forward` en lugar de
`content`/`attachments`:

```jsonc
{
  "clientMsgId": "uuid",
  "forward": {
    "messageId": "timeuuid",   // el mensaje a reenviar
    "channelId": "uuid",       // dónde está: un canal...
    // "conversationId": "uuid" // ...o un chat privado (exactamente uno de los dos)
    "showSource": true         // mostrar de qué servidor y canal viene (default false)
  }
}
```

- Quien reenvía tiene que poder **ver el original** (VIEW_CHANNEL en su canal, o ser
  participante del chat) y **escribir en el destino** (mismas reglas que un envío
  común: SEND_MESSAGES, aislamiento, bloqueos de DM). Sin acceso al original se
  responde lo mismo que si no existiera.
- El original se lee **después** de validar el destino; los archivos se copian al final,
  con todo validado (`POST /media/copy` en discordia-media): el reenviado tiene sus
  propios archivos. Los GIF de GIPHY se reusan. Un archivo que ya no está se omite.
- No lleva `content`, `attachments`, `gif`, `poll` ni `replyToMessageId` propios.
- No menciona a nadie: `mentions`, `mentionedRoles` y `mentionsEveryone` quedan vacíos
  aunque el texto copiado tenga `<@id>` (no se vuelve a notificar).
- El filtro de palabras del servidor destino aplica al texto copiado (`422 blocked_words`).
- No se reenvían avisos del sistema, encuestas ni mensajes borrados.
- El reenviado **no se edita** (`400 forwarded_message_not_editable`); se puede borrar,
  fijar, responder y reaccionar como cualquiera.
- Reintento con el mismo `clientMsgId`: devuelve el ya creado (las copias nuevas se borran).

### `forwarded`

```jsonc
// Message.forwarded
{
  "source": {                    // null si no se muestra el origen
    "serverId": "uuid",
    "serverName": "Discordia",    // se guardan al reenviar: quien lo recibe puede
    "channelId": "uuid",          // no estar en ese servidor. Pueden faltar si
    "channelName": "general",     // servers no los mandó.
    "messageId": "timeuuid"       // el original
  }
}
```

- `source` es `null` si quien reenvió eligió no mostrarlo (`showSource: false`) **o si
  el original es de un chat privado**: el origen de un DM nunca se muestra, aunque se
  pida `showSource: true`.
- Viaja en el historial, en el envío, en `message.created` (WS y RabbitMQ), en los
  fijados y en los DMs. Un mensaje borrado no la trae.

| Status | `code` | Cuándo |
| --- | --- | --- |
| `400` | `invalid_forward` | `forward` mal formado, sin o con los dos orígenes, o junto con contenido propio |
| `400` | `message_not_forwardable` | aviso del sistema, encuesta, o sin nada que reenviar |
| `404` | `forward_source_not_found` | no existe, está borrado o quien reenvía no lo puede ver |
| `503` | `media_unavailable` | media no pudo copiar los archivos |

## Vista previa de links

Cuando el texto de un mensaje (de canal o DM) trae URLs `http(s)`, el servicio arma
en segundo plano una tarjeta por URL a partir de las etiquetas OpenGraph / Twitter
Cards (`<title>` y `<meta name="description">` como fallback). El envío y la edición
**no esperan**: la respuesta y `message.created` salen sin `embeds`, y las tarjetas
llegan después por `message.updated` (canal) o `dm.updated` (DM).

```jsonc
// Message.embeds
[
  {
    "type": "link",                 // "image" si la URL es directamente una imagen
    "url": "https://github.com/",   // la URL tal como está en el mensaje
    "siteName": "GitHub",           // og:site_name, o el host sin www
    "title": "GitHub",              // hasta 256 caracteres
    "description": "...",           // hasta 350 caracteres
    "image": { "url": "https://...", "width": 1200, "height": 630 } // width/height opcionales
  }
]
```

- Hasta **3** URLs por mensaje, sin repetir y en orden. Una URL entre `<...>` no lleva
  tarjeta (como en Discord). Las que no se pueden armar no aparecen.
- **Editar** recalcula: si cambiaron, llega `message.updated` / `dm.updated` con las
  nuevas; si el texto ya no tiene links, con `embeds: []`.
- `message.updated` trae `embeds` solo cuando cambiaron. **Ausente: el cliente conserva
  las que tenía** (una edición sin tarjetas nuevas no las borra).
- Viaja en el historial, en el mensaje de un DM y en esos eventos. Un mensaje borrado
  no la trae.
- Seguridad: el servicio nunca se conecta a la red interna (IPs privadas, loopback,
  link-local con los metadatos de la nube, CGNAT, multicast), ni siquiera por una
  redirección o un DNS que resuelva ahí. Solo puertos 80/443, hasta 3 redirecciones,
  3 s y 512 KB de HTML por URL. Las imágenes las carga el cliente desde su origen.
- Configuración: `LINK_PREVIEWS_ENABLED` (default `true`), `UNFURL_TIMEOUT_MS`,
  `UNFURL_MAX_BYTES`.

## Botones (componentes)

Un **bot** (cuenta con el claim `bot` en el JWT; el gateway lo pasa como
`x-user-bot: true` y pisa el del cliente) puede poner botones en sus mensajes de
canal, p. ej. el reproductor del bot de música (⏯️ ⏭️).

```jsonc
// Message.components (solo si tiene)
[
  { "type": "button", "id": "music:toggle", "label": "Pausar o reanudar", "emoji": "⏯️" },
  { "type": "button", "id": "music:skip", "label": "Saltar", "emoji": "⏭️" }
]
```

- **Enviar:** `components` en el body de `POST /channels/:id/messages`. Hasta **5**;
  `id` de 1 a 64 caracteres (`A-Z a-z 0-9 : _ -`) sin repetir; `label` de 1 a 80
  (texto accesible, y visible si no hay `emoji`); `emoji` opcional. Una cuenta común
  recibe **403 `components_bot_only`**; una forma inválida, en una encuesta o en un
  reenvío, **400 `invalid_components`**.
- **Cambiar o sacar:** `PUT /channels/:id/messages/:messageId/components`
  `{ "components": [] }`. Solo un bot y solo sobre sus mensajes (403); borrado o
  inexistente, 404. **No marca el mensaje como editado.** Publica `message.updated`
  con `components` (vacío si se sacaron). Responde `{ channelId, messageId, components }`.
- **Tocar un botón:** `POST /channels/:id/messages/:messageId/interactions`
  `{ "componentId": "music:skip" }`. Hace falta `VIEW_CHANNEL` (y no estar aislado);
  un botón que el mensaje no tiene (o ya se sacó) es **404 `component_not_found`**.
  Responde **202** y publica `message.interaction` para el bot: el mensaje no cambia y
  el resultado lo decide el bot (p. ej. manda un mensaje nuevo).
- Viajan en el historial, en `message.created` y en `message.updated` (solo si
  cambiaron; **ausente: el cliente conserva los que tenía**). Un mensaje borrado no
  los trae. Los DMs no tienen botones.

## Endpoints REST

Base: `/` dentro de `discordia-messaging` (enrutado por el gateway).

### Historial (US 16 — F)

```
GET /channels/{channelId}/messages?limit=50&cursor={cursor}&direction=before|after
```

Para abrir un resultado de bÃºsqueda en su posiciÃ³n exacta:

```
GET /channels/{channelId}/messages?around={messageId}
```

`around` es un `timeuuid` de mensaje y no se combina con `cursor` ni `direction`.
Devuelve el mensaje pedido con hasta 25 anteriores y 25 posteriores, en orden
cronolÃ³gico. `nextCursor` permite cargar mensajes mÃ¡s antiguos; si el mensaje
ya no existe en ese canal, responde `404`. El mismo control de membresÃ­a se
aplica antes de leer el historial.

- `direction=before` (default): página hacia atrás desde `cursor`. Sin `cursor` se abre en el **bucket actual** (más recientes).
- `direction=after`: resume tras reconexión; se pide con el cursor = último `message_id` recibido.
- `limit`: 1–100, default 50.
- Respuesta `200`:

```jsonc
{
  "items": [ /* Message */ ],
  "nextCursor": "timeuuid",   // message_id del item más antiguo; null si no hay más antiguos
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
{
  "clientMsgId": "uuid",
  "content": "texto",
  "replyToMessageId": "timeuuid",  // opcional: responder a ese mensaje (null = mensaje normal)
  "mentionReplied": true,          // opcional, default true (ver Responder mensajes)
  "attachments": [{ "url": "...", "name": "foto.png" }], // opcional (ver Adjuntos)
  "gif": { "id": "3o7TKSjRrfIPjeiVyM" } // opcional, en lugar de attachments (ver GIFs)
}
```

- `201` → Message completo. Si el `client_msg_id` ya fue procesado → `200` con el Message original (idempotente, sin duplicar).
- `400` content inválido (> 2000 chars, o vacío sin adjuntos ni GIF). `403` sin permiso de enviar en el canal.
- Adjuntos inválidos: `400`/`422`/`503` (ver [Adjuntos](#adjuntos)). GIF inválido: `400`/`503` (ver [GIFs](#gifs)).
- `403` con `code: "member_timed_out"` si el autor está aislado temporalmente (ver [Aislamiento temporal](#aislamiento-temporal-timeout)).
- `422` `blocked_words`: el content tiene palabras prohibidas en el servidor (ver [Filtro de palabras prohibidas](#filtro-de-palabras-prohibidas)). No se persiste nada.
- El cliente **no** manda `mentions`: el server las deriva del `content` y las valida (ver [Menciones](#menciones)).
- `400` `invalid_reply_to`: `replyToMessageId` no es un id de mensaje, o el mensaje no existe, está borrado o es de otro canal. Se valida **después** del permiso del canal (sin acceso, `403` sin revelar si el id existe). `400` `invalid_mention_replied` si `mentionReplied` no es booleano.

### Editar mensaje (US 44 — E)

```
PATCH /channels/{channelId}/messages/{messageId}
```

```jsonc
{ "content": "nuevo texto" }
```

- `200` → Message con `edited=true`. Solo el autor. `404` si no existe, `403` si no es el autor.
- `403` `member_timed_out` si el autor está aislado temporalmente.
- `422` `blocked_words`: el nuevo content tiene palabras prohibidas; el mensaje queda como estaba.

### Filtro de palabras prohibidas

Cada servidor puede tener una lista de palabras prohibidas, que administra el
owner o un `ADMINISTRATOR` en `discordia-servers`
(`PUT /servers/{serverId}/word-filter`). Messaging no la guarda ni la cachea: la
recibe en el campo `blockedWords` del mismo `check-membership` que ya hace en
cada envío y edición, así que un cambio de la lista se aplica al siguiente
mensaje.

Si el `content` de un `POST` o un `PATCH` contiene alguna:

```jsonc
// 422
{
  "error": {
    "code": "blocked_words",
    "message": "message contains words blocked in this server",
    "words": ["troll"]   // las que chocaron, como están en la lista
  }
}
```

- El chequeo va **después** del de permisos (un 403 sigue siendo 403) y **antes**
  de resolver menciones, persistir, registrar actividad o publicar eventos: un
  mensaje bloqueado no deja rastro.
- Coincidencia por **palabra completa**, sin distinguir mayúsculas ni tildes: el
  content se pasa a minúsculas sin tildes y se parte en tokens de letras y
  números. "TROLL!" y "camion" chocan con `troll` y `camión`; "trolling" no.
- Los tokens de mención (`<@uuid>`, `<@&uuid>`) se excluyen: un UUID no puede
  chocar con una palabra.
- `words` trae cada palabra una vez, en el orden de la lista. El cliente la usa
  para informarle el motivo al autor.
- Un servers sin actualizar (sin `blockedWords`) o una lista malformada equivalen
  a lista vacía: no se filtra nada. Si servers no responde, el envío ya falla
  cerrado con 500 por el chequeo de membresía.
- No aplica a mensajes directos (la lista es de un servidor), ni a mensajes ya
  enviados, ni a los nombres de canales o usuarios.

### Eliminar mensaje (US 45 — E)

```
DELETE /channels/{channelId}/messages/{messageId}
```

- `204` → soft delete, se propaga `message.deleted`. Lo puede hacer el autor o quien tenga
  `MANAGE_MESSAGES` (o `ADMINISTRATOR`) en los permisos efectivos del canal que devuelve
  `check-membership`. Cualquier otro: `403` `forbidden`, sin cambios.
- `404` si el mensaje no existe o es de otro canal (se valida antes de escribir).
- El autor no cambia: quién lo eliminó se guarda aparte (`deleted_by`). Repetir el borrado
  no lo pisa.
- `MANAGE_MESSAGES` **no** permite editar mensajes ajenos: editar es solo del autor.
- Un miembro aislado temporalmente puede borrar sus mensajes (no suma contenido) y, si
  tiene `MANAGE_MESSAGES`, también los ajenos: el aislamiento no limita moderar.

### Reacciones (US 48 — F)

```
PUT    /channels/{channelId}/messages/{messageId}/reactions/{emoji}
DELETE /channels/{channelId}/messages/{messageId}/reactions/{emoji}
```

- Toggle idempotente para el usuario autenticado: `PUT` agrega (no-op si ya existe), `DELETE` retira (no-op si no existe).
- Los conteos por mensaje se entregan en el `Message.reactionsCount` del historial; la UI pide "quién reaccionó" con:
  `GET /messages/{messageId}/reactions`.
- `403` sin permiso de reaccionar en el canal; `404` si el mensaje o canal no existen.
- `PUT` responde `403` `member_timed_out` si el usuario está aislado temporalmente; `DELETE` (quitar su reacción) sigue permitido.
- `{emoji}` es un emoji Unicode o un emoji personalizado `<:nombre:id>` / `<a:nombre:id>`, de 1 a 80 caracteres. Uno personalizado que el usuario no puede usar → `422 unknown_emoji` (ver "Emojis personalizados").

### Aislamiento temporal (timeout)

Mientras un miembro está aislado, `check-membership` responde sin `SEND_MESSAGES`
(ni `MENTION_*`) y con `timedOutUntil` (ISO 8601 UTC). Con esa combinación, los
caminos que suman contenido a un canal de servidor responden:

```http
HTTP/1.1 403 Forbidden
```

```json
{
  "error": {
    "code": "member_timed_out",
    "message": "member is timed out until 2026-11-14T12:10:00.000Z",
    "until": "2026-11-14T12:10:00.000Z"
  }
}
```

| Camino | Aislado |
|---|---|
| `POST /channels/{id}/messages` | `403 member_timed_out` |
| `PATCH /channels/{id}/messages/{messageId}` | `403 member_timed_out` |
| `PUT .../reactions/{emoji}` | `403 member_timed_out` |
| `DELETE /channels/{id}/messages/{messageId}` | permitido |
| `DELETE .../reactions/{emoji}` | permitido |
| Historial, reacciones (GET) y WebSocket | permitido (solo lectura) |
| DMs (`/direct-messages`, `/direct-conversations`) | sin cambios: el aislamiento es por servidor |

- Nunca es `401`: los clientes tratan el 401 como sesión vencida.
- Si falta `SEND_MESSAGES` por otro motivo (sin `timedOutUntil`), se mantiene el
  error previo de cada camino: `403 forbidden` al crear; editar y reaccionar no
  exigían ese permiso y siguen igual.
- Messaging no cachea ni compara fechas: consulta a servers en cada request, así
  que el vencimiento (CA2) y el levantamiento (CA3) se reflejan en el siguiente
  intento.
- Socket.IO no tiene eventos de cliente que escriban (solo entrega), así que no
  hay un error equivalente por socket. Un aislado sigue conectado y recibiendo.

### Mensaje para un reporte (interno)

```http
GET /internal/messages/{messageId}
```

Lo usa discordia-servers al reportar un mensaje; el gateway no expone
`/internal`. Si `INTERNAL_SERVICE_TOKEN` está definido exige el header
`x-internal-token` (**401** si falta o no coincide). No chequea membresía:
quién puede reportar lo decide servers.

- **200** `{ "messageId", "channelId", "authorId", "content", "attachments", "createdAt" }`
  con el contenido vigente. `attachments` es la misma lista que en los mensajes
  (imágenes, videos, archivos y GIFs; `[]` si no tiene): servers la guarda con el
  reporte para que el moderador vea lo reportado, aunque `content` sea `""`.
- **404** si no existe, está borrado (soft delete) o su canal fue borrado.
- **400** si `messageId` no es un UUID; **500** ante un error de Cassandra.

## "Está escribiendo…" (Socket.IO, sin RabbitMQ)

Efímero: no se persiste ni pasa por RabbitMQ. Viaja por el mismo socket del
canal (un socket = un canal); el adapter de Redis lo reparte entre instancias.
Implementado en [src/ws/typing.ts](../../src/ws/typing.ts).

| Dirección | Evento | Payload |
|---|---|---|
| cliente → server | `typing.start` | — |
| server → resto del canal | `typing` | `{ "channelId": "uuid", "userId": "uuid" }` |

- Lo reciben los demás sockets del canal; el emisor no (`socket.to`). Otra
  pestaña del mismo usuario sí lo recibe: el cliente filtra su propio `userId`.
- Solo avisa quien puede escribir: `check-membership` con `SEND_MESSAGES`
  (alguien aislado o sin permiso no aparece). El resultado se reutiliza 30 s
  por socket; si servers falla, no se avisa (falla cerrado).
- Avisos del mismo socket con menos de 2 s de diferencia se descartan. El
  cliente los manda como mucho cada 3 s mientras escribe.
- No hay evento de "dejó de escribir": el cliente borra el aviso a los 8 s sin
  avisos nuevos, o cuando llega el `message.created` de ese autor.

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
  "mentionedRoles": ["uuid"],   // ids de roles mencionados (<@&roleId>), validados (CA2)
  "mentionsEveryone": false,    // @everyone validado server-side (CA3)
  "replyTo": null,     // cita del mensaje al que responde, o null (ver Responder mensajes)
  "attachments": [],   // adjuntos del mensaje (ver Adjuntos)
  "serverId": "uuid",  // opcional: ver abajo
  "parentChannelId": "uuid" // opcional, solo en message.created de un hilo: ver abajo
}
```

- `message.created` — nuevo mensaje persistido.
- `message.updated` — edit (`content`, `edited=true`). Mismos campos que `message.created`, sin `clientMsgId`. También se publica cuando cambian las vistas previas de los links, con `embeds` (ver [Vista previa de links](#vista-previa-de-links)); `edited` refleja el estado del mensaje.
- `message.deleted` — soft delete (`deleted=true`). Mismos campos que `message.updated`, con `content` siempre `""` (el texto borrado no se publica), más `deletedBy` (uuid de quien lo eliminó) y `byModerator` (`true` si no es el autor). `authorId` es siempre el autor del mensaje.

`mentions`, `mentionedRoles`, `mentionsEveryone`, `replyTo` y `attachments` viajan **solo en `message.created`**: editar o eliminar un mensaje no recalcula las menciones ni re-notifica (fuera de alcance, ver ADR-0002). `mentions` incluye a los miembros expandidos de `mentionedRoles` y de `@everyone`.

**`serverId` (opcional) en `message.created`, `message.updated` y `message.deleted`:** servidor dueño del canal. Sale del chequeo de membresía que el handler ya hace contra `discordia-servers` (`check-membership`, ver abajo); no se hace ninguna llamada extra para obtenerlo. El campo **no está presente** (no viene `null`) cuando servers no lo devuelve o no es un UUID válido (un servers sin actualizar), o con `SKIP_MEMBERSHIP_CHECK=true`. Los consumidores tienen que tolerar su ausencia.

**`parentChannelId` (opcional, solo en `message.created`):** si el canal es un hilo, el canal del que salió. También sale del mismo check-membership, sin llamadas extra. Notifications lo usa para aplicarle al hilo las preferencias de notificación de su canal. Ausente fuera de un hilo, con un servers sin actualizar o con `SKIP_MEMBERSHIP_CHECK=true`.

- `reaction.added` / `reaction.removed` — `{ eventId, type, channelId, messageId, emoji, userId }`.
- `message.pinned` — se fijó un mensaje: `{ eventId, type, channelId, messageId, userId, pinnedAt, message, systemMessage, serverId? }` (`userId` es quien lo fijó; `message` es el Message completo; `systemMessage` es el aviso que quedó en el canal, o `null`).
- `message.unpinned` — se desfijó (a mano o porque se borró el mensaje): `{ eventId, type, channelId, messageId, userId, serverId? }`.
- `message.interaction` — alguien tocó un botón: `{ eventId, type, channelId, messageId, messageAuthorId, componentId, userId, createdAt, serverId? }`. **No va a los clientes** (no está en el fanout WS): lo consume el bot autor del mensaje (ver [Botones](#botones-componentes)).
- `poll.updated` — votos o fin de una encuesta: `{ eventId, type, channelId, messageId, userId, poll, serverId? }`, con la encuesta completa ya actualizada (`userId` es quien votó o la terminó). `message.created` de una encuesta lleva `poll`; el resto de los mensajes, `poll: null`.

### Consumidos (entrada)

Este servicio consume del exchange de `discordia-servers`:

- `channel.deleted` (cola `discordia-messaging.channel-deleted`) → **borrado físico**, en este orden: (1) marca el canal en `deleted_channels`, con lo que todo request nuevo da `404 channel_deleted`; (2) desconecta los sockets del canal; (3) purga: recorre los buckets mensuales desde `channelCreatedAt` (menos un día de margen; si el evento no lo trae, desde `MESSAGING_PURGE_FLOOR_BUCKET`) hasta el mes actual y, por cada partición, borra las reacciones y el índice `messages_by_id` de cada mensaje y después la partición de `messages_by_channel`. La marca se conserva como lápida sin contenido. El `eventId` se registra **después** de la purga: si falla, el mensaje se reencola y el reintento la repite (es idempotente).
- `server.deleted` → sin efecto propio: servers publica un `channel.deleted` por cada canal del servidor y ese evento es el que purga.
- **Escrituras que compiten con el borrado:** `POST`/`PATCH`/`DELETE` de mensajes y `PUT` de reacción vuelven a mirar `deleted_channels` después de escribir; si el canal se marcó mientras tanto, purgan ese mensaje y responden `404 channel_deleted` sin publicar evento. Como el consumidor marca antes de purgar, ninguna escritura sobrevive a la purga.
- `membership.revoked` / `membership.role_changed` → invalidación de conexiones y permisos en vivo.
- `server.suspended` (cola `discordia-messaging.server-suspended`) → desconecta de inmediato los WebSockets de los canales del servidor, usando los `channelIds` que manda servers (este servicio no conoce la relación canal → servidor). No persiste nada: mientras dura la suspensión, servers responde `200 { allowed: false }` en check-membership, así que el reconnect, el historial y los envíos se rechazan con 403; al reactivar vuelven a funcionar sin limpieza de este lado. No se consume `server.reactivated`.

Los consumidores son idempotentes: mismos `eventId` → no-op (via `idempotency_store`).

## Integración con `check-membership` (ticket transversal D–F)

Al conectar el WebSocket, el server primero valida contra el endpoint de `discordia-servers`:
`GET /internal/channels/{channelId}/membership?userId={userId}` → `200 { allowed: boolean, serverId: "uuid", channelType: "TEXT" | "VOICE", permissions: string[], blockedWords: string[] }` / `403`.

- `blockedWords`: palabras prohibidas del servidor (ver [Filtro de palabras prohibidas](#filtro-de-palabras-prohibidas)). Ausente o malformado se trata como `[]`.

- `allowed` representa `VIEW_CHANNEL`: autoriza historial, reconexión y handshake WebSocket, sin exigir `SEND_MESSAGES`.
- Para crear un mensaje de canal por HTTP se exige `allowed: true` y que los permisos efectivos incluyan **VIEW_CHANNEL y SEND_MESSAGES**. Se consulta una sola vez por envío, antes de persistir o publicar eventos. Messaging no recalcula roles ni agrega bypasses para owner/ADMINISTRATOR: Servers devuelve sus permisos efectivos.
- Un array `permissions` ausente o malformado se trata como vacío para escritura: nunca se infiere `SEND_MESSAGES` de `allowed`. La lectura conserva la semántica de `allowed`.
- Servers no disponible, timeout de 5 segundos, respuesta HTTP inesperada o cuerpo inválido: falla cerrado, conservando la respuesta HTTP 500 existente. Una denegación de permisos devuelve 403. No hay persistencia ni publicación en estos casos.
- `serverId`: si viene y es un UUID, los handlers de mensajes (enviar, editar, eliminar) lo agregan a sus eventos. El adaptador tolera su ausencia en versiones anteriores.
- `parentChannelId` (opcional, solo en hilos, UUID): se reenvía en `message.created`. Un valor inválido se ignora.
- `serverName` / `channelName` (opcionales, solo con `allowed: true`): se guardan al reenviar un mensaje mostrando su origen (ver [Reenviar](#reenviar)).
- `timedOutUntil` (opcional, ISO 8601): solo viene mientras el usuario está aislado. Se usa para responder `403 member_timed_out` al crear, editar y reaccionar (ver [Aislamiento temporal](#aislamiento-temporal-timeout)). Un valor inválido se ignora.
- Socket.IO solo entrega mensajes; no hay un evento de cliente para crearlos. DM mantiene su autorización separada. No se implementa invalidación nueva de sockets abiertos.
- `SKIP_MEMBERSHIP_CHECK=true` conserva el bypass explícito de desarrollo (lectura y envío, sin consultar Servers); debe estar desactivado para aplicar permisos reales.

- Cada envío HTTP se autoriza nuevamente, incluso si existe un socket conectado. La deduplicación de reenvíos se resuelve por `client_msg_id`, no por el contrato WS.
- El contrato exacto del endpoint lo pinnea D en `discordia-docs`; acá solo se referencia su uso.

## Integración con la validación de menciones (CA1 usuarios, CA2 roles)

Para validar las menciones del `content`, el server llama a `discordia-servers`:

```
GET /internal/servers/{serverId}/mentions?userIds={csv}&roleIds={csv}&everyone=true
X-User-Id: <UUID del autor>
→ 200 {
    "userIds": ["uuid", ...],   // miembros pedidos + roles/everyone expandidos
    "roleIds": ["uuid", ...],   // roles del servidor que el autor puede mencionar
    "everyone": false           // true si @everyone fue aceptado (CA3)
  }
```

- `serverId` sale del mismo chequeo de membresía que ya hace el handler de envío (`check-membership`, arriba), así que no se agrega una llamada extra para obtenerlo.
- `userIds`, `roleIds` y `everyone` son opcionales, pero al menos uno debe ir; se mandan solo los que tienen candidatos.
- `X-User-Id` es el autor del mensaje: servers lo usa para evaluar `MENTION_ROLES`/`MENTION_EVERYONE` y decidir si acepta los roles o `@everyone`. Sin autor (o sin permiso) `roleIds` vuelve vacío y `everyone: false`; no es un error.
- `roleIds` aceptados se **expanden a sus miembros**, que ya vienen sumados en `userIds`. Messaging descarta cualquier rol que no haya pedido (defensa ante una respuesta inesperada).
- `everyone=true` se **expande a todos los miembros del servidor**; `everyone` en la respuesta confirma si fue aceptado. Messaging solo marca `mentionsEveryone` cuando lo pidió y la respuesta trae `true`.
- Es un endpoint **interno**. Devuelve intersección para usuarios y validación + expansión para roles y `@everyone`.
- **Fail-soft:** si el endpoint no responde (error/timeout/status != 200), el envío sigue con `mentions: []`, `mentionedRoles: []` y `mentionsEveryone: false`.

## Autorización de emojis personalizados (ADR 0005)

En POST de mensajes (incluidos respuestas y reenvíos), PATCH y PUT de reacciones,
Messaging consulta `GET /internal/emojis?ids=&userId=` de Servers para validar
actividad y pertenencia al origen. El `serverId` del destino proviene del chequeo
de membresía, nunca del body. Un emoji del servidor actual no consulta Billing.
Si hay algún emoji utilizable de otro servidor, consulta una sola vez
`GET /billing/me/premium/benefits` con identidad autenticada y token interno si
está configurado. Ausente o vacío, se omite el header y se verifica Premium igual.
Se requiere cobertura pagada vigente, aunque la renovación esté cancelada.

Texto normal, Unicode y GIFs del buscador no dependen de Billing. Los emojis
personalizados animados sí usan esta política. Un emoji eliminado o sin acceso
al origen se transforma en `:nombre:` en texto nuevo; en reacciones devuelve
`422 unknown_emoji`. Premium no sustituye pertenencia al origen.

Errores nuevos: `403 premium_required` para cobertura ausente/vencida;
`503 premium_verification_unavailable` para falla, configuración ausente o
respuesta inválida de Billing. Se conserva `503 emoji_lookup_unavailable` para
fallas de Servers. No se persiste ni publica ni se copian adjuntos al rechazar.

Un reenvío constituye un nuevo uso de todos sus emojis; no cambia el original.
Editar permite conservar la cantidad original de apariciones de cada token
exacto del contenido persistido, incluso si fue eliminado o venció Premium.
Cada aparición adicional o token alterado es un nuevo uso y se autoriza.
No se reescribe historial; DELETE de reacción no consulta Billing ni Servers por
emojis. Los sockets distribuyen eventos y no agregan nuevas entradas de escritura.

Cada intento HTTP se reautoriza, incluido un retry con el mismo `clientMsgId`:
puede devolver 403/503 aunque un intento anterior se haya guardado. Se conserva
la clave ante respuestas ambiguas y se consulta historial; no se revoca el envío
anterior ni se crea un nuevo evento por el rechazo.
