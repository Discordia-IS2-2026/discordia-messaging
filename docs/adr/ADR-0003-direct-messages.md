# ADR 0003: persistencia y tiempo real de mensajes directos

Estado: REST y tiempo real Web implementados.

Messaging conserva conversaciones y mensajes privados en Cassandra. Se mantienen
las decisiones de orden por timeuuid, particiones mensuales y soft delete de ADR
0002, pero con tablas separadas de mensajes y reacciones de canales. Así los
endpoints existentes de canales no pueden resolver ni modificar un mensaje privado.

La identidad de la conversación es un UUID v5 derivado de una pareja ordenada de
UUIDs normalizados y un namespace fijo. Los participantes son inmutables y un
INSERT IF NOT EXISTS evita que primeros envíos simultáneos creen conversaciones
distintas. `direct_conversations_by_user` proyecta la conversación para cada uno.
Se corrige la fecha inicial si un reintento tardío persiste un mensaje más antiguo.

`direct_messages` usa `(conversation_id, bucket)` como partición y `message_id`
timeuuid como clustering DESC. `direct_reactions` se particiona por mensaje y
agrupa emoji/usuario. Toda operación comprueba participación en la capa HTTP y
resuelve el mensaje dentro de la partición de la conversación solicitada.

`direct_send_keys` usa `(author_id, conversation_id)` como partición y client_msg_id
como clustering. La clave guarda el timeuuid, contenido original y estado persistido
sin TTL. Un LWT reclama el ID, seguido de inserción condicional del mensaje y
proyecciones reparables. Solo se responde después de escribir ambos índices por
usuario. Las tablas no forman una transacción: tras un fallo parcial puede existir
un mensaje o una proyección hasta que el cliente reintente. El reintento conserva
el ID original y no sobrescribe ediciones o borrados. No se garantiza visibilidad
atómica de ambos inboxes frente a fallos entre escrituras.

Se acepta el costo de LWT para este primer flujo privado a cambio de idempotencia
y concurrencia correctas. Las claves sin TTL y particiones de idempotencia/inbox
requieren revisar retención y tamaño si aumenta el volumen. El historial recorre
meses vacíos hasta el comienzo de la conversación; una futura optimización puede
indexar buckets activos. Las conversaciones se listan por UUID con paginación
estable; ordenar por última actividad queda para la integración de las pantallas.

Gateway autentica y enruta; Messaging también verifica el JWT para que llamadas
directas a su puerto no puedan suplantar autores mediante x-user-id. Users verifica
que exista el destinatario. La consulta interna usa REST directo, sin Gateway.

El tiempo real privado usa el recorrido existente de Messaging: eventos RabbitMQ
con routing keys `direct.*`, consumo deduplicado y fanout Socket.IO con adapter
Redis. Se separa el namespace `/direct` y sus rooms por usuario para no mezclar
permisos de canales con los de conversaciones. La conexión pertenece al usuario
autenticado, por lo que un primer mensaje puede crear una conversación visible
para el destinatario sin que ya estuviera suscrito a su ID.

La publicación es best effort como en canales, sin outbox transaccional; la
persistencia no se revierte si Rabbit falla. REST recupera el historial al
reconectar o volver a la pestaña. La pantalla Web escucha una sola conexión por
usuario/pestaña, preserva eventos recibidos durante snapshots y no hace polling.
Bloqueos, lectura y la pantalla Mobile se incorporarán por etapas. No se
reutilizan las subscriptions de servidores para conversaciones privadas.
