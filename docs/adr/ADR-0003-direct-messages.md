# ADR 0003: persistencia y tiempo real de mensajes directos

Estado: REST, tiempo real Web/Mobile, evento de notificación y bloqueos de MD en backend implementados.

Actualización: [ADR 0004](ADR-0004-durable-direct-events.md) reemplaza las
limitaciones de recuperación y publicación best effort de `dm.created` descritas
abajo. Los demás flujos mantienen las decisiones de este documento.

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
con routing keys `dm.*`, consumo deduplicado y fanout Socket.IO con adapter
Redis. Se separa el namespace `/direct` y sus rooms por usuario para no mezclar
permisos de canales con los de conversaciones. La conexión pertenece al usuario
autenticado, por lo que un primer mensaje puede crear una conversación visible
para el destinatario sin que ya estuviera suscrito a su ID.

La publicación es best effort como en canales, sin outbox transaccional; la
persistencia no se revierte si Rabbit falla. REST recupera el historial al
reconectar o volver a la pestaña. La pantalla Web escucha una sola conexión por
usuario/pestaña, preserva eventos recibidos durante snapshots y no hace polling.
Lectura e interfaz de bloqueo se incorporarán por etapas. No se reutilizan las
subscriptions de servidores para conversaciones privadas.

`dm.created` es el único evento de creación de MD en `discordia.messaging`,
compartido por Notifications y el consumidor de chat en colas independientes:
contiene únicamente eventId, type, conversationId, messageId, senderId, recipientId
y createdAt. No reutiliza `message.created` ni lleva texto. Se publica después
de persistir el mensaje y ambos índices, solo desde la petición que logró la
inserción condicional de un mensaje nuevo; editar, borrar o reintentar no notifica.
El consumidor de chat obtiene el snapshot desde Cassandra, valida los dos
participantes y el autor, y emite `dm.created` por Socket.IO para Web/Mobile.
Los cinco nombres coinciden entre RabbitMQ, Socket.IO y el core compartido:
`dm.created`, `dm.updated`, `dm.deleted`, `dm.reaction.added`, `dm.reaction.removed`.
No publica otro evento RabbitMQ. Los fallos
transitorios de lectura se reencolan antes de deduplicar el ID; los datos
inconsistentes se descartan. Se eliminan todos los bindings anteriores `direct.*`
al iniciar, permitiendo consumir entregas antiguas pendientes y normalizar sus
nombres durante la transición. Se deben desplegar Messaging y Web y reconstruir
Mobile con esta versión del core; los clientes anteriores escuchan otros nombres.
Ediciones, borrados y reacciones conservan sus payloads completos.

`direct_blocks` almacena los bloqueos de MD por `(blocker_id, blocked_id)` sin TTL.
Messaging es dueño de esta política de entrega de MD, no de un bloqueo global de
cuentas ni de mensajes de canal. La identidad del dueño proviene del JWT en los
endpoints `/direct-messages/blocks/:userId`. Antes de escribir, todo envío consulta
ambas direcciones del bloqueo; rechaza con 403 sin mensajes ni eventos si cualquiera
está activa. GET devuelve mi bloqueo (`blocked`) y la disponibilidad de envío
(`canSend`). Cada usuario puede quitar solo su propio bloqueo.
Las lecturas/escrituras usan local quorum: un bloqueo terminado se observa en
envíos posteriores. No se promete una transacción entre bloquear y un envío que
ya había iniciado su comprobación. Si la comprobación falla, no se entrega.

La tabla es aditiva en `db/schema.cql`; hay que volver a aplicar la migración
antes de desplegar esta versión. No requiere variables ni rutas nuevas de Gateway
o cambios en Infra: el migrador existente monta este schema. La publicación sigue
siendo best effort, sin garantía de recuperación de eventos tras un fallo parcial
de Cassandra o RabbitMQ; un outbox sería una etapa independiente.
