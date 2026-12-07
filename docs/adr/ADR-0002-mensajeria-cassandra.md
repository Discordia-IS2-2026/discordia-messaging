# ADR 0002 — Almacenamiento de mensajería: Cassandra y su esquema

- Estado: Aceptado
- Fecha: 2026-09-12
- Actualizado: 2026-10-19 — mención a roles (CA2): columna `mentioned_roles` en `messages_by_channel`
- Autores: F (Propuesto), E (Coordinación del contrato)
- Repos afectados: `discordia-messaging`
- Relacionado con: ADR #1 (descomposición), ADR de mensajería (Rabbit vs Redis/Kafka/NATS)

## Contexto

El Duo 3 (E/F) construye la mensajería en tiempo real del sistema (US 15/16/44/45/48). Los requisitos son:

- Historial paginado por canal, en orden cronológico, con reconexión sin pérdida de mensajes tras una desconexión breve (US 16).
- Editar y eliminar mensajes en tiempo real (US 44/45).
- Reacciones con emoji idempotentes en tiempo real (US 48).
- Múltiples instancias del servicio corriendo en paralelo, propagando mensajes vía pub/sub (RNF Mensajería).

El RNF exige al menos una base SQL y una NoSQL. Los dominios de `discordia-users` y `discordia-servers` ya usan PostgreSQL. Mensajería necesita justificar otra tecnología.

Carga esperada: alta proporción de escrituras distribuidas (un mensaje se escribe y recién ahí se difunde), lecturas de historia ordenadas por timestamp, sin joins complejos, y lecturas de "últimos N mensajes" muy frecuentes para los canales activos.

## Decisión

**Cassandra es la base de datos de mensajería.** RabbitMQ es el broker de fanout y eventos entre servicios (detallado en el ADR de mensajería).

### Esquema

```sql
-- Fuente de verdad del mensaje. Partición por (channel_id, bucket) para evitar
-- particiones calientes; clustering por timeuuid DESC para orden cronológico
-- y paginación eficiente (los mensajes más recientes son los primeros).
CREATE TABLE IF NOT EXISTS messages_by_channel (
    channel_id   uuid,
    bucket       int,          -- año*100 + mes, ej: 202609
    message_id   timeuuid,     -- ordena cronológicamente y es único
    author_id    uuid,
    content      text,
    mentions     set<uuid>,    -- ids de usuarios mencionados, validados server-side
    mentioned_roles set<uuid>, -- ids de roles mencionados (CA2), validados server-side
    mentions_everyone boolean,  -- @everyone validado server-side (CA3)
    reply_to_message_id timeuuid, -- mensaje del mismo canal al que responde (null si no es respuesta)
    attachments  text,         -- JSON [{url, name, contentType, sizeBytes}]: solo referencias,
                               -- los archivos viven en discordia-media (migración 0004)
    edited       boolean,
    deleted      boolean,
    PRIMARY KEY ((channel_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- Índice liviano: resuelve editar/eliminar/reaccionar por message_id sin conocer
-- el bucket (Cassandra exige la partición completa en UPDATE/DELETE).
CREATE TABLE IF NOT EXISTS messages_by_id (
    message_id   timeuuid,
    channel_id   uuid,
    bucket       int,
    author_id    uuid,
    PRIMARY KEY (message_id)
);

-- Reacciones por mensaje. Partición por message_id; clustering (emoji, user_id)
-- permite toggle idempotente y listar quién reaccionó qué.
CREATE TABLE IF NOT EXISTS reactions_by_message (
    message_id   timeuuid,
    emoji        text,
    user_id      uuid,
    added_at     timeuuid,
    PRIMARY KEY (message_id, emoji, user_id)
);

-- Idempotencia explícita para envíos (client_msg_id) y para eventos de RabbitMQ.
-- Un solo store con TTL evita acumular filas de reintentos ya resueltos.
CREATE TABLE IF NOT EXISTS idempotency_store (
    operation_key  text,       -- client_msg_id o correlación del evento
    context        text,       -- JSON: canal, bucket, message_id, tipo, status
    created_at     timestamp,
    PRIMARY KEY (operation_key)
) WITH default_time_to_live = 86400;  -- 24 hs de retención
```

### Decisión de bucketing

La partición es `(channel_id, bucket)` y el bucket es `año*100 + mes` derivado del timestamp del mensaje. Motivos:

- **Evitar particiones calientes**: un canal muy activo concentraría todo en una sola partición sin bucketizar. Con bucketing mensual la carga se reparte en el tiempo.
- **Determinismo en la lectura**: al abrir el canal se lee el bucket del año-mes actual (el de "hoy"), sin necesidad de buscar el máximo. El scroll hacia atrás baja de bucket al agotar el actual.
- **Criterio de tamaño**: se apunta a mantener cada partición por debajo de ~100 MB. Con un mensaje promedio de ~400 B eso es del orden de 250k filas por mes; para los canales atípicos más activos la granularidad es **configurable por servidor** (default mensual, se puede bajar a diaria). El valor queda parametrizado en configuración y se documenta en el README del servicio.

### Paginación

- Orden natural por `message_id` (timeuuid) **DESC**: la página inicial trae los más recientes.
- El cursor es un string opaco que codifica `bucket:messageId`.
- "Antes" (historia): `WHERE channel_id=? AND bucket=? AND message_id < ? LIMIT n`; al agotar el bucket, se consulta el bucket anterior.
- "Después" (resume/reconexión): `WHERE channel_id=? AND bucket=? AND message_id > ? LIMIT n`.
- El timestamp de display sale de `toTimestamp(message_id)`, sin columnas extra.

### Edición, eliminación y reacciones por `message_id`

Como `bucket` está en la partition key, `UPDATE`/`DELETE` sobre `messages_by_channel` exige la partición completa. `messages_by_id` resuelve `message_id → (channel_id, bucket, author_id)` y habilita:

- Edit (US 44): verificar autoría → `UPDATE messages_by_channel SET content=?, edited=true WHERE ...`.
- Delete (US 45): soft delete (`deleted=true`) para preservar orden y paginación y evitar tombstones. Limpieza física diferida.
- Reacciones (US 48): toggle `INSERT`/`DELETE` sobre `reactions_by_message` con clave exacta, idempotente bajo reintento.

### Menciones

El formato de mención (`<@userId>`) y su validación están en el contrato (`docs/contracts/mensajeria.contract.md`). A nivel de esquema:

- `mentions` es un `set<uuid>` en `messages_by_channel`: un conjunto sin orden, que deduplica el mismo usuario mencionado dos veces y hace idempotente el `INSERT` del mensaje. Solo guarda ids **ya validados** contra los miembros del servidor; el `content` conserva el token tal cual.
- `mentioned_roles` (CA2) es otro `set<uuid>` con los roles **aceptados** del `content` (`<@&roleId>`): el rol pertenece al servidor y el autor tenía `MENTION_ROLES` al enviar. `mentions` ya incluye a los miembros expandidos de esos roles, así que Notifications y el resaltado no cambian; `mentioned_roles` solo sirve para renderizar el chip del rol y para que un cliente sepa que el token fue validado.
- `mentions_everyone` (CA3) es un `boolean` que indica si el autor tenía `MENTION_EVERYONE` y usó `@everyone`. `mentions` ya incluye a todos los miembros expandidos, así que el fan-out no cambia; el flag sirve para renderizar el chip `@everyone` sin adivinar por el tamaño de `mentions`.
- No se indexa ni se consulta por `mentions`/`mentioned_roles` en el hot path (leer "dónde me mencionaron" es responsabilidad de `discordia-notifications`, que persiste su propia proyección). Acá el dato viaja al cliente en el historial y en el evento `message.created`.
- La validación es fail-soft: si `discordia-servers` no responde (o no confirma el rol/permiso), el mensaje se persiste con `mentions`/`mentioned_roles` vacíos. Un fallo de validación nunca tumba el envío (Cassandra es la fuente de verdad del mensaje).
- Editar o eliminar un mensaje no recalcula `mentions`/`mentioned_roles` en esta iteración (re-notificar por edición queda fuera de alcance). Un mensaje `deleted=true` se entrega con ambos conjuntos vacíos.

### Idempotencia: store con LWT, no LWT sobre el mensaje

`client_msg_id` por sí solo no deduplica (Cassandra no tiene UNIQUE). Un `INSERT ... IF NOT EXISTS` (LWT) directamente sobre `messages_by_channel` se descartó: es costoso, y además necesita la partition key completa en runtime. En cambio:

- El envío es un `INSERT` directo (hot path sin LWT) con `message_id` nuevo.
- En paralelo se registra `client_msg_id → message_id` en `idempotency_store` con `INSERT ... IF NOT EXISTS`. Si el reintento trae el mismo `client_msg_id`, la lectura del store devuelve el `message_id` ya persistido y el server responde 200 con el mensaje existente (sin duplicar).
- Los consumidores de eventos de RabbitMQ usan el mismo store con la correlación del evento como `operation_key`.

Consecuencia operativa: el LWT requiere `serial consistency LOCAL_QUORUM`; se configura así en el driver.

### Evolución del esquema: migraciones al arrancar

`CREATE TABLE IF NOT EXISTS` no modifica tablas existentes: en producción faltaban
`mentions`, `mentioned_roles` y `mentions_everyone` en `messages_by_channel` y el
servicio se rompió. Desde entonces:

- `db/schema.cql` describe el estado completo y sigue siendo idempotente (baseline).
- Todo cambio a una tabla existente es una migración numerada en `db/migrations/`
  (`0001_add_mentions.cql`, ...), que nunca se edita una vez mergeada.
- El servicio las aplica al arrancar, antes de HTTP/WS/consumers
  (`src/migrations/`): keyspace y tablas de control, lock con
  `INSERT ... IF NOT EXISTS USING TTL` para que dos instancias no migren a la vez,
  baseline, migraciones pendientes en orden y registro en
  `schema_migrations (version, applied_at, checksum)`.
- Un `ALTER TABLE ... ADD` de una columna que ya existe se toma como aplicado (bases
  con columnas agregadas a mano). Una migración aplicada con otro checksum frena el
  arranque.

Reglas completas en `db/README.md`.

### Índices de lectura por servidor (búsqueda y galería)

`messages_by_channel` solo se lee por canal y mes. Las vistas que cruzan los
canales de un servidor tienen tablas propias, particionadas también por canal y
mes, que **solo ubican mensajes**: el contenido y el flag `deleted` se leen siempre
de `messages_by_channel`, y los permisos se piden a Servers en cada página.

- Búsqueda: `message_search_buckets` y `message_search_postings`
  (`docs/contracts/message-search.contract.md`).
- Galería multimedia: `media_by_channel ((channel_id, kind, bucket), message_id)` y
  `media_buckets_by_channel ((channel_id, kind), bucket)`, una fila por mensaje y
  pestaña (`image`, `video`, `file`; sin GIFs)
  (`docs/contracts/media-gallery.contract.md`).

Son tablas nuevas, así que las crea el baseline (`CREATE TABLE IF NOT EXISTS`), sin
migración. Los datos anteriores se cargan con un job de backfill que corre una vez
por base (`message_search_jobs`).

## Alternativas descartadas

- **PostgreSQL para mensajes**: ya se usa para los dominios relacionales; no suma diversidad NoSQL que el RNF pide. La paginación por `OFFSET` no escala con volumen de un canal activo, y escalar escritura horizontal requiere sharding manual sin un mecanismo natural para particionar por canal. Queda como candidato solo para el outbox/idempotencia de eventos; se eligió centralizar en Cassandra para mantener una sola tecnología en el servicio.
- **MongoDB**: no ofrece un ordenamiento estable por timestamp con paginación por cursor tan directo y pierde la fortaleza de Cassandra para modelos de escritura distribuida con clustering por rango. No aportaba una ventaja concreta sobre Cassandra para este workload.
- **Redis como almacén**: persistencia no garantizada; el historial largo no cabe en memoria y la historia optativa de búsqueda lo haría inviable.
- **DynamoDB (manejado)**: vendor lock-in con AWS y necesidad de emular el mismo comportamiento en local; el stack local ya usa MinIO como emulador de storage y no se quiere multiplicar emuladores.
- **LWT sobre `messages_by_channel`**: descartado por costo en el hot path de envío (ver arriba).
- **Herramienta externa de migraciones (por ejemplo cassandra-migrate) o un job aparte**: suma otra dependencia o un paso de deploy que se puede olvidar. El runner propio es chico, corre con el mismo driver y garantiza que ninguna versión del servicio arranque con un schema viejo.

## Consecuencias

- **Denormalización**: los mensajes no se "unen" con el autor. La lectura de autoría se resuelve con `messages_by_id` + estado del cliente (o cache), no con joins.
- **Consistencia eventual entre tablas**: `messages_by_channel` y `messages_by_id`/`reactions_by_message` no son transaccionales. Se mitiga escribiendo el índice `messages_by_id` en la misma request antes del ack; una lectura inmediatamente posterior puede, en el peor caso, no verlo (tolerable y documentado). El soft delete y el toggle de reacción son operaciones por clave única, no afectadas por esto.
- **Borrado de canal/servidor**: la eliminación masiva atraviesa N buckets; no es un `DELETE` simple. Decisión (US "Eliminar servidor desde el backoffice", que exige borrado permanente): el consumo de `channel.deleted` hace **las dos cosas**: marca el canal en `deleted_channels` (lápida que bloquea escrituras nuevas) y después itera los buckets desde `channelCreatedAt` hasta el mes actual, borrando reacciones e índice por mensaje y luego cada partición. `server.deleted` no necesita efecto propio porque servers emite un `channel.deleted` por canal. Las escrituras concurrentes se cubren con un chequeo posterior a la escritura. Los `DELETE` de Cassandra dejan tombstones: el dato deja de ser legible al instante y desaparece del disco tras `gc_grace_seconds` y una compactación.
- **Retención**: `idempotency_store` con TTL auto-limpia reintentos resueltos; `messages_by_channel` no tiene TTL (el historial debe persistir).
- **Pruebas de carga (k6)**: el criterio de bucket y el tamaño de partición se validan con el escenario de envío/entrega en tiempo real.