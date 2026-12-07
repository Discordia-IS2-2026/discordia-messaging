-- Botones en los mensajes (los pone un bot, p. ej. el reproductor del bot de
-- música): JSON [{type, id, label, emoji}]. Ver src/data/components.ts.
ALTER TABLE messages_by_channel ADD components text;
