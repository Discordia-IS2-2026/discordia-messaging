# Mensajes directos: REST y tiempo real

Las conversaciones pertenecen a Messaging y tienen exactamente dos participantes
inmutables. No requieren un servidor o canal de discordia-servers.

## Autenticación y permisos

Todos los endpoints requieren `Authorization: Bearer <access_token>`, tanto por
Gateway (`http://localhost:3000`) como al llamar directamente a Messaging
(`http://localhost:4030`). Messaging verifica firma HS256, expiración, tipo access
y revocación con el mecanismo existente. `authorId`, `userId` y `x-user-id` enviados
por el cliente no pueden cambiar la identidad autenticada.

Solo los dos participantes pueden consultar la conversación, su historial y sus
reacciones. Solo el autor puede editar o borrar sus mensajes. Cada usuario agrega
o quita únicamente sus propias reacciones.

## Endpoints

| Método | Ruta | Resultado |
| --- | --- | --- |
| POST | `/direct-messages` | Primer envío o continuación indicando destinatario; crea la conversación si hace falta |
| GET | `/direct-conversations` | Mis conversaciones, paginadas |
| GET | `/direct-conversations/:conversationId` | Participantes y fecha de creación |
| POST | `/direct-conversations/:conversationId/messages` | Enviar en una conversación existente |
| GET | `/direct-conversations/:conversationId/messages` | Historial paginado |
| GET | `/direct-conversations/:conversationId/messages/:messageId` | Un mensaje |
| PATCH | `/direct-conversations/:conversationId/messages/:messageId` | Editar un mensaje propio |
| DELETE | `/direct-conversations/:conversationId/messages/:messageId` | Borrar un mensaje propio (soft delete) |
| PUT | `/direct-conversations/:conversationId/messages/:messageId/reactions/:emoji` | Agregar mi reacción |
| DELETE | `/direct-conversations/:conversationId/messages/:messageId/reactions/:emoji` | Quitar mi reacción |
| GET | `/direct-conversations/:conversationId/messages/:messageId/reactions` | Reacciones agrupadas con usuarios y conteos |
| PUT | `/direct-messages/blocks/:userId` | Bloquear los MD de ese usuario; 204, idempotente |
| DELETE | `/direct-messages/blocks/:userId` | Quitar mi bloqueo; 204, idempotente |
| GET | `/direct-messages/blocks/:userId` | Consultar mi bloqueo y disponibilidad de envío: `{ "blocked": boolean, "canSend": boolean }` |

Primer envío:

```json
{
  "recipientId": "UUID_DEL_OTRO_USUARIO",
  "content": "Hola",
  "clientMsgId": "ID_UNICO_GENERADO_POR_EL_CLIENTE"
}
```

En una conversación existente, el cuerpo es `{ "content": "Hola", "clientMsgId": "..." }`.

Adjuntos: los dos envíos aceptan `attachments: [{ "url": "...", "name": "foto.png" }]`
(hasta 10; imágenes, PDF, TXT, ZIP, DOCX, XLSX o videos de hasta 10 MB, o 50 MB con Premium), con las mismas reglas y errores que
los mensajes de canal (ver [Adjuntos](mensajeria.contract.md#adjuntos)). Con al menos
un adjunto, `content` puede ser `""`. Se validan después de comprobar al destinatario.
GIFs: en lugar de `attachments`, `gif: { "id": "<id de GIPHY>" }` (ver
[GIFs](mensajeria.contract.md#gifs)). Se guarda como adjunto con `kind: "gif"` y
`content` también puede ser `""`.
Reenviar: en lugar de `content`, `forward: { messageId, channelId | conversationId, showSource }`
(ver [Reenviar](mensajeria.contract.md#reenviar)). El mensaje trae `forwarded`; si el
original es de un chat privado, `forwarded.source` es siempre `null`. Un reenviado no
se edita (`400 forwarded_message_not_editable`).
El destinatario se obtiene de sus participantes; ningún campo adicional cambia
los participantes. No se admite enviarse mensajes a uno mismo. Messaging consulta
`GET /users?ids=<recipientId>` directamente a Users con el token del solicitante;
no crea mensajes para usuarios inexistentes y devuelve 503 si no puede validarlos.

El dueño de un bloqueo se obtiene exclusivamente del JWT. Si B bloquea a A,
los envíos A → B y B → A por cualquiera de las dos rutas devuelven 403
`direct_message_blocked`, sin guardar mensaje, conversación, índices ni clave de
idempotencia y sin publicar eventos. El bloqueo se comprueba en la capa de datos,
antes de escribir; si no puede consultarse Cassandra, se rechaza el envío.
Cada bloqueo tiene un dueño, pero impide nuevos envíos en ambos sentidos. No modifica
el historial ni mensajes de canales. `blocked` indica exclusivamente mi bloqueo;
`canSend` es falso si cualquiera de los dos participantes tiene un bloqueo activo.
Desbloquear quita solo mi bloqueo; si el otro participante también me bloqueó,
el envío sigue deshabilitado. La API funciona incluso antes de existir una conversación.

Respuesta de envío (201 nuevo; 200 reintento ya completado):

```json
{
  "conversationId": "uuid",
  "messageId": "timeuuid",
  "authorId": "uuid",
  "content": "Hola",
  "edited": false,
  "deleted": false,
  "createdAt": "2026-10-08T15:00:00.000Z",
  "reactionsCount": 0,
  "attachments": [],
  "clientMsgId": "ID_UNICO_GENERADO_POR_EL_CLIENTE"
}
```

`clientMsgId` tiene de 1 a 200 caracteres y se deduplica por autor y conversación.
Un reintento con contenido o adjuntos distintos devuelve 409 `idempotency_conflict`. La clave
no expira: un reintento tardío tampoco duplica el mensaje. Los reintentos reparan
escrituras parciales sin sobrescribir mensajes ya editados o borrados.

Edición: `{ "content": "Texto actualizado" }`; respuesta 200 con `edited: true`.
Contenido de 1 a 2000 caracteres. El borrado responde 204; conserva posición e ID,
pero toda consulta devuelve `content: ""`, `attachments: []` y `reactionsCount: 0`; los archivos de sus adjuntos se borran de media. No se puede editar
ni agregar reacciones a un mensaje borrado. Las reacciones de un mensaje borrado
se consultan como lista vacía.

Agregar una reacción devuelve 201, o 200 si ya existía. Quitarla devuelve 204,
incluso si no existía. Codificar `emoji` como componente de URL.

### Mensajes fijados

Como en Discord, cualquiera de los dos participantes fija y desfija mensajes de
cualquiera de los dos (hasta 50 por chat, en `direct_pins_by_conversation`):

- `GET /direct-conversations/{conversationId}/pins` → `200 { conversationId, items }`,
  con `items: [{ messageId, pinnedBy, pinnedAt, message }]` del fijado más reciente al
  más viejo; los mensajes borrados o inexistentes no aparecen.
- `PUT /direct-conversations/{conversationId}/pins/{messageId}` → `201 { conversationId,
  messageId, pinnedBy, pinnedAt, message, systemMessage }` y publica `dm.pinned`; si ya
  estaba fijado, `200` con el fijado original, sin aviso ni evento. `403`
  `direct_message_blocked` si hay un bloqueo en cualquier sentido, `404` si el mensaje
  no existe o está borrado, `409` `pin_limit_reached`, `400`
  `system_message_not_pinnable` para un aviso del sistema.
- `DELETE /direct-conversations/{conversationId}/pins/{messageId}` → `204`; si estaba
  fijado publica `dm.unpinned`. Se puede desfijar aunque haya un bloqueo.
- Borrar un mensaje fijado lo desfija (y publica `dm.unpinned`).
- El historial marca `pinned: true` en los fijados.
- Fijar deja un **aviso del sistema** en el chat: un mensaje con `content: ''`,
  `authorId` = quien fijó y `system: { type: 'pin', pinnedMessageId }` ("X fijó un
  mensaje"). No pasa por `dm.created` (no notifica); su autor lo puede borrar; no se
  edita (`400` `system_message_not_editable`). Un aviso borrado conserva `system`.

## Paginación

Conversaciones: `?limit=50&cursor=<conversationId>`; límite 1–100. Respuesta
`{ "items": [...], "nextCursor": "uuid o null" }`. Orden estable por UUID de la
conversación, no por última actividad. Cada conversación tiene `conversationId`,
`participantIds` y `createdAt`.

Historial: `?limit=50&direction=before|after&cursor=<messageId>`; límite 1–100.
Sin cursor se obtienen los mensajes más recientes. `after` requiere cursor.
Los items siempre vienen en orden cronológico ascendente. Respuesta
`{ "items": [...], "nextCursor": "timeuuid o null", "prevCursor": null }`.
Si `nextCursor` existe, continuar en la misma dirección con ese cursor. Se recorren
meses calendario desde la fecha de creación hasta el presente, incluyendo cambios
de año. El almacenamiento está particionado por conversación y mes.

Errores: `{ "error": { "code": "...", "message": "..." } }`.
400 validación; 401 autenticación; 403 participante/autor incorrecto; 404 conversación,
mensaje o destinatario inexistente; 409 idempotencia incompatible; 503 Users indisponible.

## Configuración y alcance

Nueva variable de Messaging: `USERS_SERVICE_URL=http://localhost:8000` para ejecución
local; Docker Compose configura `http://users:8000`. Se conservan JWT_SECRET,
Cassandra y Redis existentes. No se modifican archivos `.env` reales.

Web y Mobile tienen pantallas privadas con entrega en vivo. Los bloqueos de MD
se aplican en backend. Web y Mobile muestran avisos de bloqueo, conservan el historial y
deshabilitan el envío; bloquear y desbloquear requieren confirmación. Los estados
de lectura, los contadores de no leídos y las llamadas privadas quedan como etapas
posteriores. Los clientes consultan `{ blocked, canSend }` sin eventos
de bloqueo ni polling periódico.

## Eventos privados

Messaging publica en el exchange existente `discordia.messaging` (topic):

- `dm.created`: único evento de creación de MD, compartido por Notifications
  y el consumidor de chat, con routing key exacta `dm.created`:

  ```json
  {
    "eventId": "uuid",
    "type": "dm.created",
    "conversationId": "uuid",
    "messageId": "timeuuid",
    "senderId": "uuid",
    "recipientId": "uuid",
    "createdAt": "ISO"
  }
  ```

  El relay lo publica después de persistir el mensaje y sus dos índices de inbox.
  `eventId` es el mismo timeuuid que `messageId`, estable en todas las recuperaciones.
  `senderId` es el autor autenticado; `recipientId` proviene de los participantes
  de la conversación. `createdAt` es la fecha del mensaje, no la de publicación.
  No incluye `content`, el objeto `message`, el nombre del usuario ni datos de
  canal. Notifications debe enlazar su propia cola a `dm.created`; puede resolver
  `senderId` para mostrar «Nuevo mensaje de X». Estar desconectado no impide
  entregar: el mensaje queda disponible en el historial del destinatario.
  Un bloqueo rechazado no crea un pendiente. Una escritura parcial aceptada sí se
  recupera automáticamente. Reintentos y publicaciones ambiguas pueden repetir
  la entrega física del mismo evento, con los mismos identificadores: los
  consumidores deduplican por `eventId` y Notifications también por `messageId`.
  Editar, borrar o reaccionar no crea un nuevo `dm.created`.
- `dm.updated`, `dm.deleted`:
  `{ eventId, type, conversation, message }`, con el mensaje completo y sus flags.
- `dm.reaction.added`, `dm.reaction.removed`:
  `{ eventId, type, conversation, messageId, userId, emoji, reactions }`, con el
  estado agrupado completo de las reacciones.
- `dm.pinned`: `{ eventId, type, conversation, messageId, userId, pinnedAt, message,
  systemMessage }` (`systemMessage` es el aviso que quedó en el chat, o `null`).
- `dm.unpinned`: `{ eventId, type, conversation, messageId, userId }`.

`conversation` contiene los dos participantes canónicos obtenidos de Cassandra;
el cliente no puede elegir destinatarios del evento. Reintentos de envío y
reacciones sin cambios no crean un evento lógico nuevo. Los eventos no usan los
routing keys de canales.

`dm.created` está separado de `message.created` (canales). Ya no se publica
`direct.message.created` en RabbitMQ: un envío nuevo publica solamente
en `dm.created`. Notifications y el chat deben usar colas diferentes enlazadas a
esa misma routing key; cada consumidor recibe una copia, sin competir por ella.

La cola durable `discordia-messaging.ws-fanout` consume esos routing keys,
incluido `dm.created`. Para ese evento consulta el mensaje y la conversación en
Cassandra, valida autor y destinatario contra los datos guardados y recupera el
texto únicamente para el chat. No publica otro evento Rabbit. Usa el mismo nombre
Socket.IO `dm.created` con `{ eventId, type, conversation, message }`, para que
Web/Mobile reciban sus snapshots completos. Los cinco nombres (`dm.created`,
`dm.updated`, `dm.deleted`, `dm.reaction.added`, `dm.reaction.removed`) coinciden
en RabbitMQ y Socket.IO; el core compartido escucha esos nombres. Un fallo temporal
de Cassandra reencola el evento antes de reclamar su `eventId`; referencias
inválidas se descartan. La inicialización elimina todos los bindings durables
anteriores `direct.message.*` y `direct.reaction.*`, aunque permite procesar
entregas antiguas ya encoladas convirtiendo su tipo al nombre nuevo `dm.*`.
El consumidor deduplica por `eventId` y emite en Socket.IO, namespace `/direct`, a las rooms
`user:<participantId>`. El adapter Redis mantiene el fanout entre instancias.
Cada socket privado verifica JWT access HS256 y revocación, y se une solo a la
room de su identidad; ni query params ni `auth.userId` pueden cambiarla. No
requiere channelId ni pertenencia a un servidor. Las rooms están aisladas de
las de canales por el namespace.

Para desplegar el cambio de nombres hay que actualizar Messaging y Web, y
reconstruir e instalar Mobile con el core actualizado. Un APK o una pestaña con
la versión anterior sigue escuchando `direct.*` y no recibe los nuevos nombres.
No se cambian los endpoints REST, el namespace `/direct`, las variables ni los
eventos de mensajes de canal.

Web conecta `io('/direct', { auth: { token }, query: { token },
transports: ['websocket'] })` usando la ruta existente `/socket.io` de Gateway;
Gateway verifica y quita el token del upgrade, y Messaging vuelve a validar
el handshake del namespace. Hay una conexión privada por pestaña en Messages,
compartida por la lista y el chat activo. No requiere nuevas variables ni rutas
de Gateway/Infra.

### "Está escribiendo…"

Efímero, por el namespace `/direct` (sin persistencia ni RabbitMQ).

| Dirección | Evento | Payload |
|---|---|---|
| cliente → server | `dm.typing.start` | `{ "conversationId": "uuid" }` |
| server → el otro participante | `dm.typing` | `{ "conversationId": "uuid", "userId": "uuid" }` |

- El destino sale de la conversación guardada (`getDirectConversation`), nunca
  de un id del cliente: un tercero que no participa no puede avisar.
- Con un bloqueo en cualquier sentido no se avisa (mismo criterio que enviar).
- Participante y bloqueo se reutilizan 30 s por socket y conversación; avisos
  de la misma conversación con menos de 2 s de diferencia se descartan.
- Un `conversationId` que no es UUID se ignora sin respuesta.

### Entrega durable de nuevos MD

Antes de escribir el mensaje, Messaging guarda un intent en
`direct_event_outbox`, sin TTL. Solo responde 201/200 después de guardar mensaje,
ambas bandejas y clave persistida; la respuesta no espera a RabbitMQ. Si falla el
intent no se escribe ni confirma el MD. Si falla una escritura posterior, el
intent permite completarla incluso sin reintento del cliente; este debe
conservar `clientMsgId` cuando la respuesta sea ambigua.

El relay arranca automáticamente con el servicio y revisa pendientes cada
segundo, con 16 particiones y páginas de hasta 50 filas por partición. Repara
escrituras parciales sin sobrescribir ediciones/borrados y publica `dm.created`
con un canal de confirmaciones dedicado. Exige que existan las colas durables
`discordia-messaging.ws-fanout` y `discordia-notifications.messaging`; cada
consumidor declara su cola y el publicador asegura sus bindings. Si falta alguna,
reconecta y conserva el pendiente, sin bloquear la API.

Solo un ack del broker permite guardar `direct_send_keys.event_published=true`
y después borrar el pendiente. Nack, desconexión, timeout, evento no ruteable o
falla de persistencia conservan el trabajo para un próximo intento/reinicio.
La publicación es al menos una vez: un reinicio después del ack puede repetir
el mismo `eventId`, sin duplicar mensajes ni pendientes de lectura en los
consumidores idempotentes. Un reintento ya publicado no vuelve a encolarse.

La migración `0002_direct_event_outbox.cql` y la tabla nueva se aplican al arrancar
en local y producción. No hacen falta variables ni un contenedor adicional. La
recuperación automática cubre intents creados con esta versión; no reconstruye
eventos perdidos antes de instalarla. Ediciones, borrados y reacciones conservan
la política best effort y se reconcilian desde el historial REST al reconectar.

## Prueba manual con dos usuarios y un tercero

Desde `discordia-infra`, con Docker en ejecución:

```bash
docker compose up -d cassandra
docker compose run --rm messaging-migrate
docker compose up -d --build users messaging gateway
```

El schema es aditivo; no borrar volúmenes. Obtener tokens de tres cuentas existentes
mediante el login habitual y usar Postman/Insomnia contra Gateway, con Bearer token.

1. A envía a B por `POST /direct-messages`; guardar `conversationId` y `messageId`.
2. A y B consultan `/direct-conversations`: aparece la misma conversación.
3. B consulta su historial y responde por `/direct-conversations/:id/messages`.
4. A reenvía exactamente el primer cuerpo: 200, mismo ID y ningún duplicado.
5. A edita su mensaje: 200. B intenta editar o borrar ese mensaje: 403.
6. Ambos agregan reacciones, consultan sus conteos y quitan sus propias reacciones.
7. C intenta consultar, enviar, editar, borrar o reaccionar en la conversación: 403.
8. A borra su mensaje: 204. Ambos ven un mensaje borrado con contenido vacío.
9. Crea otra conversación y usa su ID para editar el primer mensaje: 404, sin cambios.
10. Sin token, token vencido o refresh token: 401.
11. Notifications enlaza una cola propia al exchange `discordia.messaging` con
    binding `dm.created`. Un envío nuevo publica el JSON anterior sin texto;
    editar, borrar y reaccionar no crea otro `dm.created`. Un reintento de entrega
    conserva el mismo `eventId` y no debe incrementar dos veces los no leídos.
12. B hace `PUT /direct-messages/blocks/<id de A>` con su token. A intenta enviar
    a B y B intenta enviar a A por ambas rutas: 403 y ningún mensaje/evento nuevo.
    GET de B devuelve `blocked: true, canSend: false`; GET de A devuelve
    `blocked: false, canSend: false`. B elimina su bloqueo con DELETE y ambos
    pueden volver a enviar, si no hay otro bloqueo activo: 201 y `dm.created`.

Los tests automatizados de esta etapa usan doubles de Cassandra/Users/Redis y
verifican el ruteo real HTTP de Gateway. La prueba manual valida el stack completo.

Prueba Web: mantener A y B en Messages, enviar un primer mensaje sin refrescar
la lista de B, abrirlo y responder. Editar, borrar y reaccionar desde ambas
sesiones; los cambios deben aparecer en vivo. Desconectar B, enviar y editar
desde A, y reconectar B: el historial debe recuperarse sin botones. Abrir una
segunda pestaña de A: ambas reciben una copia. C no debe recibir ningún evento
privado de A/B, aun intentando usar sus IDs en el handshake.

## Emojis externos y Premium (ADR 0005)

Todos los emojis personalizados utilizables en DMs requieren Premium vigente y
pertenencia al servidor de origen. La política se aplica a ambos POST de envío,
PATCH y PUT de reacciones; los reenvíos desde DMs o canales también son usos nuevos.
El autor se obtiene del JWT validado, ignorando identidades del body/headers.
La validación de Servers precede a una única consulta autenticada de beneficios
a Billing, y esta precede a copias de adjuntos y persistencia.
El token interno es opcional: ausente o vacío se omite el header, sin omitir la
validación de Premium. Si Billing exige token, debe coincidir con el del emisor.

Errores: `403 premium_required` si no hay cobertura;
`503 premium_verification_unavailable` si Billing no permite verificarla;
`503 emoji_lookup_unavailable` si falla Servers. No se guarda ni publica al rechazar.
Servers excluye eliminados y orígenes inaccesibles: el texto nuevo usa `:nombre:`
y una reacción nueva devuelve `422 unknown_emoji`.

Una edición conserva hasta la cantidad de apariciones de cada token exacto del
body persistido, sin requerir Premium actual para conservarlo; nuevas apariciones
o tokens alterados se autorizan normalmente. Historial y DELETE de reacción se
conservan. Texto normal, Unicode y GIFs del buscador no consultan Billing.

Los reintentos HTTP vuelven a autorizarse y pueden recibir 403/503 después de un
envío aceptado. Mantener el mismo `clientMsgId` ante respuestas ambiguas y consultar
historial. El relay del ADR 0004 completa los intents ya aceptados sin consultar
Billing ni volver a autorizar; este cambio no modifica su recuperación.
