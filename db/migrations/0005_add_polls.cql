-- Encuestas: marca en el mensaje. Las tablas polls_by_message y
-- poll_votes_by_message las crea el schema base (CREATE TABLE IF NOT EXISTS).
ALTER TABLE messages_by_channel ADD has_poll boolean;
