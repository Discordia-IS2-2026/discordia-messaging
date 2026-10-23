-- Menciones en messages_by_channel (CA1 usuarios, CA2 roles, CA3 @everyone).
-- Bases creadas antes de las menciones no tienen estas columnas: CREATE TABLE
-- IF NOT EXISTS de schema.cql no las agrega. Una sentencia por columna: si
-- alguna ya existe (prod las tiene agregadas a mano), el runner la saltea sin
-- frenar las demás.
ALTER TABLE messages_by_channel ADD mentions set<uuid>;
ALTER TABLE messages_by_channel ADD mentioned_roles set<uuid>;
ALTER TABLE messages_by_channel ADD mentions_everyone boolean;
