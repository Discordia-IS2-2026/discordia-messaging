-- Quién eliminó el mensaje: el autor o alguien con MANAGE_MESSAGES. author_id no
-- cambia. null en los mensajes vivos y en los eliminados antes de esta columna
-- (entonces solo podía eliminarlos su autor).
ALTER TABLE messages_by_channel ADD deleted_by uuid;
