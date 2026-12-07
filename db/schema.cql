-- Schema de discordia-messaging (Cassandra).
-- Fuente de verdad: docs/adr/ADR-0002-mensajeria-cassandra.md
-- No modificar columnas/tipos/TTL sin actualizar el ADR primero.

CREATE KEYSPACE IF NOT EXISTS discordia_messaging
    WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};

USE discordia_messaging;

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
    has_poll     boolean,      -- el mensaje es una encuesta (ver polls_by_message)
    system_type  text,         -- aviso del sistema ('pin'); null en los mensajes comunes
    system_ref   timeuuid,     -- mensaje al que se refiere el aviso (el fijado)
    attachments  text,         -- JSON [{url, name, contentType, sizeBytes}] (null si no tiene)
    forwarded    text,         -- JSON {"source": {...} | null} si es un reenvío (null si no)
    embeds       text,         -- JSON [{type, url, title, ...}]: vistas previas de links (null si no tiene)
    components   text,         -- JSON [{type, id, label, emoji}]: botones que puso un bot (null si no tiene)
    edited       boolean,
    deleted      boolean,
    deleted_by   uuid,         -- quién lo eliminó (autor o moderador); null si no está eliminado
    PRIMARY KEY ((channel_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- Historial minimo de actividad: no se purga al borrar mensajes o canales.
CREATE TABLE IF NOT EXISTS activity_messages_by_server (
    server_id   uuid,
    bucket      int,
    message_id  timeuuid,
    author_id   uuid,
    PRIMARY KEY ((server_id, bucket), message_id)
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

-- Encuesta de un mensaje (1:1 con messages_by_channel.has_poll = true).
-- answers es JSON [{answerId, text, emoji}]: se escribe una vez y no se edita.
-- ended_at solo se completa si el autor la termina antes de expires_at.
CREATE TABLE IF NOT EXISTS polls_by_message (
    message_id        timeuuid,
    question          text,
    answers           text,
    allow_multiselect boolean,
    expires_at        timestamp,
    ended_at          timestamp,
    PRIMARY KEY (message_id)
);

-- Votos de una encuesta. Partición por message_id: una lectura trae todos los
-- votos; clustering (user_id, answer_id) permite cambiar el voto de un usuario.
CREATE TABLE IF NOT EXISTS poll_votes_by_message (
    message_id   timeuuid,
    user_id      uuid,
    answer_id    int,
    PRIMARY KEY ((message_id), user_id, answer_id)
);

-- Mensajes fijados de un canal (como en Discord). Una partición por canal, con
-- a lo sumo 50 filas (MAX_PINS_PER_CHANNEL en src/data/pins.ts): el historial la
-- lee entera para marcar `pinned` y la lista se ordena por pinned_at en memoria.
-- Desfijar o borrar el mensaje borra la fila; channel.deleted borra la partición.
CREATE TABLE IF NOT EXISTS pins_by_channel (
    channel_id   uuid,
    message_id   timeuuid,
    pinned_by    uuid,
    pinned_at    timestamp,
    PRIMARY KEY ((channel_id), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- Idempotencia explícita para envíos (client_msg_id) y para eventos de RabbitMQ.
-- Un solo store con TTL evita acumular filas de reintentos ya resueltos.
CREATE TABLE IF NOT EXISTS idempotency_store (
    operation_key  text,       -- client_msg_id o correlación del evento
    context        text,       -- JSON: canal, bucket, message_id, tipo, status
    created_at     timestamp,
    PRIMARY KEY (operation_key)
) WITH default_time_to_live = 86400;  -- 24 hs de retención

-- Lápida de canales borrados (evento channel.deleted). Se escribe ANTES de
-- purgar los mensajes del canal (src/data/purge.ts): desde ese momento los
-- endpoints de mensajes y la conexión WS rechazan el channelId, así ningún
-- request nuevo escribe durante ni después de la purga. No guarda contenido.
-- Sin TTL: tiene que persistir para que un request tardío no reviva el canal.
CREATE TABLE IF NOT EXISTS deleted_channels (
    channel_id   uuid,
    deleted_at   timestamp,
    PRIMARY KEY (channel_id)
);

-- Private conversations and messages have separate tables from server channels.
-- Pair identity is a deterministic UUID v5; participants never change.
CREATE TABLE IF NOT EXISTS direct_conversations (
    conversation_id uuid PRIMARY KEY,
    first_user_id uuid,
    second_user_id uuid,
    created_at timestamp
);

-- Stable UUID order supports keyset pagination without ALLOW FILTERING.
CREATE TABLE IF NOT EXISTS direct_conversations_by_user (
    user_id uuid,
    conversation_id uuid,
    first_user_id uuid,
    second_user_id uuid,
    created_at timestamp,
    PRIMARY KEY ((user_id), conversation_id)
);

CREATE TABLE IF NOT EXISTS direct_messages (
    conversation_id uuid,
    bucket int,
    message_id timeuuid,
    author_id uuid,
    content text,
    attachments text, -- JSON [{url, name, contentType, sizeBytes}] (null si no tiene)
    system_type text, -- aviso del sistema ('pin'); null en los mensajes comunes
    system_ref timeuuid, -- mensaje al que se refiere el aviso (el fijado)
    forwarded text, -- JSON {"source": {...} | null} si es un reenvío (null si no)
    embeds text, -- JSON [{type, url, title, ...}]: vistas previas de links (null si no tiene)
    edited boolean,
    deleted boolean,
    PRIMARY KEY ((conversation_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- No TTL: a retry remains idempotent even after 24 hours. The saved message ID
-- and content also allow recovery after a partial failure between tables.
CREATE TABLE IF NOT EXISTS direct_send_keys (
    author_id uuid,
    conversation_id uuid,
    client_msg_id text,
    message_id timeuuid,
    content text,
    attachments text, -- los del envío: el reintento tiene que traer los mismos
    forwarded text, -- marca del reenvío (null si no es uno)
    persisted boolean,
    event_published boolean,
    PRIMARY KEY ((author_id, conversation_id), client_msg_id)
);

-- Write-ahead DM delivery intents. References only: content stays in send keys
-- and messages. Pending rows have no TTL; only a confirmed publication removes
-- them. Fixed shards and keyset pages avoid a full-table scan on every retry.
CREATE TABLE IF NOT EXISTS direct_event_outbox (
    shard int,
    message_id timeuuid,
    conversation_id uuid,
    author_id uuid,
    recipient_id uuid,
    client_msg_id text,
    PRIMARY KEY ((shard), message_id)
) WITH CLUSTERING ORDER BY (message_id ASC);

-- Mensajes fijados de un chat privado: igual que pins_by_channel (a lo sumo 50).
CREATE TABLE IF NOT EXISTS direct_pins_by_conversation (
    conversation_id uuid,
    message_id timeuuid,
    pinned_by uuid,
    pinned_at timestamp,
    PRIMARY KEY ((conversation_id), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

CREATE TABLE IF NOT EXISTS direct_reactions (
    message_id timeuuid,
    emoji text,
    user_id uuid,
    PRIMARY KEY ((message_id), emoji, user_id)
);

-- A block is owned by its recipient. No TTL: it remains until explicitly removed.
CREATE TABLE IF NOT EXISTS direct_blocks (
    blocker_id uuid,
    blocked_id uuid,
    PRIMARY KEY ((blocker_id), blocked_id)
);

-- Search is partitioned by channel, calendar month and literal n-gram/author.
-- No content is returned from this index: validate candidates against live messages.
CREATE TABLE IF NOT EXISTS message_search_buckets (
    channel_id uuid,
    bucket int,
    PRIMARY KEY ((channel_id), bucket)
) WITH CLUSTERING ORDER BY (bucket DESC);

CREATE TABLE IF NOT EXISTS message_search_postings (
    channel_id uuid,
    bucket int,
    search_key text,
    created_at timestamp,
    message_id text,
    PRIMARY KEY ((channel_id, bucket, search_key), created_at, message_id)
) WITH CLUSTERING ORDER BY (created_at DESC, message_id DESC);

-- Galería multimedia del servidor (docs/contracts/media-gallery.contract.md).
-- Una fila por mensaje y pestaña ('image' | 'video' | 'file'; los GIFs no van):
-- solo ubica el mensaje, los adjuntos se leen de messages_by_channel. Partición
-- por canal, pestaña y mes, como messages_by_channel.
CREATE TABLE IF NOT EXISTS media_by_channel (
    channel_id   uuid,
    kind         text,
    bucket       int,
    message_id   timeuuid,
    PRIMARY KEY ((channel_id, kind, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- Meses con algo de cada pestaña: la galería no consulta particiones vacías.
CREATE TABLE IF NOT EXISTS media_buckets_by_channel (
    channel_id   uuid,
    kind         text,
    bucket       int,
    PRIMARY KEY ((channel_id, kind), bucket)
) WITH CLUSTERING ORDER BY (bucket DESC);

-- Successful historical backfills survive container recreation and restarts.
CREATE TABLE IF NOT EXISTS message_search_jobs (
    job text PRIMARY KEY,
    completed_at timestamp
);
