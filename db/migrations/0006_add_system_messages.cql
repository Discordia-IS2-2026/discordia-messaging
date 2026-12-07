-- Avisos del sistema ("X fijó un mensaje"): tipo y mensaje al que se refieren.
-- Las tablas de fijados (pins_by_channel, direct_pins_by_conversation) las crea
-- el schema base (CREATE TABLE IF NOT EXISTS).
ALTER TABLE messages_by_channel ADD system_type text;
ALTER TABLE messages_by_channel ADD system_ref timeuuid;
ALTER TABLE direct_messages ADD system_type text;
ALTER TABLE direct_messages ADD system_ref timeuuid;
