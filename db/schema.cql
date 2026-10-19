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

-- Marca canales borrados (evento channel.deleted). No itera particiones
-- físicamente — usa la alternativa de "marca el canal como eliminado" que
-- el ADR-0002 ("Borrado de canal/servidor") deja abierta. El historial
-- existente en messages_by_channel queda intacto; lo que cambia es que
-- los 3 endpoints de mensajes y la conexión WS rechazan channelIds marcados
-- acá. Sin TTL: a diferencia de idempotency_store, esto debe persistir
-- indefinidamente (igual que messages_by_channel).
CREATE TABLE IF NOT EXISTS deleted_channels (
    channel_id   uuid,
    deleted_at   timestamp,
    PRIMARY KEY (channel_id)
);
