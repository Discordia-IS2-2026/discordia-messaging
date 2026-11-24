-- Vista previa de links: tarjetas (OpenGraph) de las URLs del mensaje, como
-- JSON [{type, url, siteName, title, description, image}]. Las completa un job
-- en segundo plano después del envío o la edición (src/jobs/link-embeds.ts).
ALTER TABLE messages_by_channel ADD embeds text;
ALTER TABLE direct_messages ADD embeds text;
