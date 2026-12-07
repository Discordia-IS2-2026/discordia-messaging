-- Adjuntar archivos: lista JSON de { url, name, contentType, sizeBytes } (los
-- archivos viven en discordia-media). En canales, en DMs y en las send keys de
-- DMs (el reintento idempotente y la recuperación del relay la necesitan).
ALTER TABLE messages_by_channel ADD attachments text;
ALTER TABLE direct_messages ADD attachments text;
ALTER TABLE direct_send_keys ADD attachments text;
