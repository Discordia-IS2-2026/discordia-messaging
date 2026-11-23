-- Reenviar mensajes: marca del reenvío (JSON {"source": {...} | null}) en los
-- mensajes de canal y de chats privados, y en las claves de envío de DMs (el
-- relay de dm.created reconstruye el mensaje desde ahí).
ALTER TABLE messages_by_channel ADD forwarded text;
ALTER TABLE direct_messages ADD forwarded text;
ALTER TABLE direct_send_keys ADD forwarded text;
