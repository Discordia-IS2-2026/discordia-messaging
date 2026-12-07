# Galería multimedia del servidor

Estado: implementado en `feat/galeria_multimedia` de Messaging.
Requiere el esquema aditivo (`media_by_channel`, `media_buckets_by_channel`) y
cargar el índice de los adjuntos que ya existían (ver "Puesta en marcha").

## Alcance

Ver, separados en **imágenes, videos y archivos**, los adjuntos que se mandaron
en los canales de un servidor que el usuario puede ver. No incluye mensajes
directos, hilos ni GIFs de GIPHY (no son archivos del servidor). Messaging
resuelve la galería y Servers sigue siendo la autoridad de membresías y acceso a
canales, igual que en la búsqueda (`message-search.contract.md`). Gateway ya
deriva `/messages` a Messaging: no requiere cambios.

## Endpoint

`GET /messages/media`

Los clientes llaman al Gateway con `Authorization: Bearer <access_token>`.
Messaging valida el JWT access HS256, su expiración y revocación. La identidad
nunca se toma de `x-user-id` enviado por el cliente.

| Parámetro | Regla |
| --- | --- |
| `serverId` | UUID obligatorio. |
| `kind` | Obligatorio: `image`, `video` o `file`. |
| `limit` | Entero entre 10 y 100; por defecto 50. Máximo de adjuntos por página. |
| `cursor` | Cursor opaco opcional de la página siguiente. |

Se rechazan parámetros desconocidos o repetidos. Un cursor inválido, o usado con
otro usuario, servidor o pestaña, produce `400 invalid_cursor`.

```http
GET /messages/media?serverId=<uuid>&kind=image
GET /messages/media?serverId=<uuid>&kind=file&limit=30&cursor=<cursor>
```

### Pestañas

La pestaña sale del tipo **real** del archivo (el que guardó Messaging al validar
el adjunto contra Media, no el que declaró el cliente):

| `kind` | Tipos |
| --- | --- |
| `image` | `image/*` (hoy JPG, PNG y WebP) |
| `video` | `video/*` (hoy MP4, WebM y MOV) |
| `file` | el resto (hoy PDF) |

Los adjuntos con `kind: "gif"` (GIPHY) no aparecen en ninguna pestaña.

## Respuesta

`200 OK`, del más reciente al más antiguo, con `Cache-Control: private, no-store`:

```json
{
  "items": [
    {
      "messageId": "<timeuuid>",
      "channelId": "<uuid>",
      "authorId": "<uuid>",
      "createdAt": "2026-11-25T14:00:00.000Z",
      "attachment": {
        "url": "https://…/attachment/<uuid>.png",
        "name": "foto.png",
        "contentType": "image/png",
        "sizeBytes": 123456
      }
    }
  ],
  "nextCursor": "…"
}
```

- Hay un ítem por adjunto: un mensaje con tres fotos da tres ítems con el mismo
  `messageId`, en el orden en que se adjuntaron.
- **Un mensaje nunca se corta entre páginas**: si sus adjuntos no entran en lo
  que queda de `limit`, pasa entero a la página siguiente (por eso `limit` es al
  menos 10, el máximo de adjuntos de un mensaje).
- `nextCursor` es `null` cuando no hay más. No se promete un total.
- Una página puede venir vacía con `nextCursor` (por ejemplo, muchos mensajes
  eliminados seguidos): el cliente sigue pidiendo.
- `channelId` + `messageId` permiten "Ir al mensaje".

### Errores

| Status | `error.code` | Cuándo |
| --- | --- | --- |
| 400 | `invalid_query` | Parámetros inválidos, desconocidos o repetidos. |
| 400 | `invalid_cursor` | Cursor adulterado o de otra consulta. |
| 401 | `unauthorized` | Sin token, token inválido, de otro tipo o revocado. |
| 403 / 404 | `forbidden` | El usuario no es miembro del servidor. |
| 503 | `media_gallery_unavailable` | Servers o Cassandra no responden. Nunca se convierte en lista vacía. |

## Permisos y vigencia

Son los de la búsqueda (se reusa `accessibleSearchChannels`): solo canales con
`allowed: true` y `VIEW_CHANNEL` efectivo, sin canales borrados, consultados con
la identidad del JWT y aunque `SKIP_MEMBERSHIP_CHECK=true`. El acceso se vuelve
a verificar antes de responder cada página. Un cursor no conserva permisos.

El índice solo ubica mensajes: los adjuntos se leen siempre de la fila vigente
de `messages_by_channel`, así un mensaje eliminado no aparece aunque su fila del
índice siga ahí.

## Almacenamiento

```sql
media_by_channel ((channel_id, kind, bucket), message_id)   -- message_id DESC
media_buckets_by_channel ((channel_id, kind), bucket)        -- bucket DESC
```

Una fila por mensaje y pestaña, partición por canal, pestaña y mes (como
`messages_by_channel`). La lista de meses evita consultar particiones vacías.
No se usa `ALLOW FILTERING` ni se recorre el historial en las consultas.

| Momento | Índice |
| --- | --- |
| Enviar (y reenviar a un canal) | Se indexa antes de responder. Un reintento con el mismo `clientMsgId` repara el índice si había fallado. |
| Editar | Sin cambios: editar no toca los adjuntos. |
| Eliminar (autor o moderador) | Se borra la fila (best effort: si falla, la lectura igual lo descarta). |
| `channel.deleted` | Se borran las particiones del canal al purgarlo. |

Se examinan hasta 500 mensajes por petición. Las comprobaciones de permisos a
Servers son las mismas que las de la búsqueda (hasta diez simultáneas).

## Puesta en marcha

Desde Infra, con el mismo Compose del despliegue:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs messaging-media-backfill
```

`messaging-media-backfill` espera a la migración y corre el job con `--once`. La
marca `media-gallery-v1` en `message_search_jobs` registra el éxito por base de
datos: los arranques siguientes lo omiten. `Exited (0)` es lo esperado.

Para forzar otra carga (por ejemplo, después de importar historial):

```bash
docker compose -f docker-compose.prod.yml run --rm messaging-media-backfill node dist/jobs/backfill-media-gallery.js
```

En desarrollo: `npm run media:backfill` desde Messaging.
