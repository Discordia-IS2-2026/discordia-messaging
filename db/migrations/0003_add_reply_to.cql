-- Responder mensajes: id del mensaje (del mismo canal) al que responde.
-- Bases creadas antes no tienen la columna: CREATE TABLE IF NOT EXISTS de
-- schema.cql no la agrega. Si ya existe, el runner la saltea.
ALTER TABLE messages_by_channel ADD reply_to_message_id timeuuid;
