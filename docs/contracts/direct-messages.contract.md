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

Primer envío:

```json
{
  "recipientId": "UUID_DEL_OTRO_USUARIO",
  "content": "Hola",
  "clientMsgId": "ID_UNICO_GENERADO_POR_EL_CLIENTE"
}
```

En una conversación existente, el cuerpo es `{ "content": "Hola", "clientMsgId": "..." }`.
El destinatario se obtiene de sus participantes; ningún campo adicional cambia
los participantes. No se admite enviarse mensajes a uno mismo. Messaging consulta
`GET /users?ids=<recipientId>` directamente a Users con el token del solicitante;
no crea mensajes para usuarios inexistentes y devuelve 503 si no puede validarlos.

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
  "clientMsgId": "ID_UNICO_GENERADO_POR_EL_CLIENTE"
}
```

`clientMsgId` tiene de 1 a 200 caracteres y se deduplica por autor y conversación.
Un reintento con contenido distinto devuelve 409 `idempotency_conflict`. La clave
no expira: un reintento tardío tampoco duplica el mensaje. Los reintentos reparan
escrituras parciales sin sobrescribir mensajes ya editados o borrados.

Edición: `{ "content": "Texto actualizado" }`; respuesta 200 con `edited: true`.
Contenido de 1 a 2000 caracteres. El borrado responde 204; conserva posición e ID,
pero toda consulta devuelve `content: ""` y `reactionsCount: 0`. No se puede editar
ni agregar reacciones a un mensaje borrado. Las reacciones de un mensaje borrado
se consultan como lista vacía.

Agregar una reacción devuelve 201, o 200 si ya existía. Quitarla devuelve 204,
incluso si no existía. Codificar `emoji` como componente de URL.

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

Web tiene una pantalla privada con entrega en vivo. Bloqueos, estados de lectura,
contadores de no leídos y la pantalla Mobile quedan como etapas posteriores.

## Eventos privados

Messaging publica en el exchange existente `discordia.messaging` (topic):

- `direct.message.created`, `direct.message.updated`, `direct.message.deleted`:
  `{ eventId, type, conversation, message }`, con el mensaje completo y sus flags.
- `direct.reaction.added`, `direct.reaction.removed`:
  `{ eventId, type, conversation, messageId, userId, emoji, reactions }`, con el
  estado agrupado completo de las reacciones.

`conversation` contiene los dos participantes canónicos obtenidos de Cassandra;
el cliente no puede elegir destinatarios del evento. Reintentos de envío y
reacciones sin cambios no publican un evento nuevo. Los eventos no usan los
routing keys de canales.

La cola durable `discordia-messaging.ws-fanout` consume esos routing keys,
deduplica por `eventId` y emite en Socket.IO, namespace `/direct`, a las rooms
`user:<participantId>`. El adapter Redis mantiene el fanout entre instancias.
Cada socket privado verifica JWT access HS256 y revocación, y se une solo a la
room de su identidad; ni query params ni `auth.userId` pueden cambiarla. No
requiere channelId ni pertenencia a un servidor. Las rooms están aisladas de
las de canales por el namespace.

Web conecta `io('/direct', { auth: { token }, query: { token },
transports: ['websocket'] })` usando la ruta existente `/socket.io` de Gateway;
Gateway verifica y quita el token del upgrade, y Messaging vuelve a validar
el handshake del namespace. Hay una conexión privada por pestaña en Messages,
compartida por la lista y el chat activo. No requiere nuevas variables ni rutas
de Gateway/Infra.

Los mensajes se guardan por REST antes de publicar. Como en canales, la
publicación es best effort, sin outbox transaccional: una caída del broker no
revierte la escritura ni convierte un envío persistido en un error HTTP.
No se ofrece garantía de notificación en vivo durante esa caída. El historial
durable se reconcilia por REST al conectar, reconectar o regresar a la pestaña,
incluidas ediciones, borrados y reacciones. No hay polling periódico ni botones
de actualización; los botones de reintento solo aparecen ante errores.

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

Los tests automatizados de esta etapa usan doubles de Cassandra/Users/Redis y
verifican el ruteo real HTTP de Gateway. La prueba manual valida el stack completo.

Prueba Web: mantener A y B en Messages, enviar un primer mensaje sin refrescar
la lista de B, abrirlo y responder. Editar, borrar y reaccionar desde ambas
sesiones; los cambios deben aparecer en vivo. Desconectar B, enviar y editar
desde A, y reconectar B: el historial debe recuperarse sin botones. Abrir una
segunda pestaña de A: ambas reciben una copia. C no debe recibir ningún evento
privado de A/B, aun intentando usar sus IDs en el handshake.
