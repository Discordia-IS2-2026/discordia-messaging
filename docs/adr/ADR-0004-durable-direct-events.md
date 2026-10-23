# ADR 0004: recuperación durable de eventos de MD

Estado: implementado. Reemplaza la publicación best effort de `dm.created` y la
recuperación dependiente del cliente descritas en ADR 0003. No cambia la política
de eventos de canales ni de ediciones, borrados o reacciones.

## Problema

Guardar un MD y publicar su evento son operaciones sobre sistemas distintos.
Una caída entre ambas, o entre la escritura del mensaje y las bandejas, dejaba
un MD sin entrega en vivo ni proyección de no leídos. La inserción condicional
ya había ocurrido, por lo que reintentar no recuperaba el evento.

## Decisión

Se reclama primero el ID estable en `direct_send_keys` y después se escribe un
intent sin TTL en `direct_event_outbox`, **antes** de escribir mensaje o bandejas.
El intent referencia la clave de envío, que ya conserva el contenido original;
no duplica texto privado. No se responde exitosamente sin un intent durable.
Una caída antes del intent no puede dejar un mensaje confirmado o escrito.

Cassandra no permite combinar estos LWT de distintas particiones en una única
transacción. Por eso se usa una operación recuperable con registro previo:
el relay puede terminar cualquier escritura posterior, aunque el proceso muera
y el cliente no vuelva a intentarlo. Las inserciones condicionales conservan el
mensaje original y nunca revierten una edición/borrado. La recuperación no vuelve
a comprobar bloqueos posteriores: termina un envío que ya había sido aceptado.

El relay recorre 16 particiones fijas mediante páginas keyset acotadas, sin scan
global. Continúa después de fallos por fila, para no ocultar trabajo posterior,
y vuelve al comienzo al finalizar cada recorrido. Varias réplicas pueden
recuperar el mismo intent: los IDs y las operaciones de dominio son idempotentes.

Un publicador separado usa `createConfirmChannel`, mensajes persistentes y
`mandatory`. Sus bindings requieren las colas durables de chat y Notifications;
no se descarta una publicación antes de que Notifications haya declarado su cola.
Reconecta automáticamente; nack, return, cierre y timeout fallan explícitamente.
El booleano de `publish()` solo indica presión del buffer, nunca confirmación.

Después del ack se guarda un recibo permanente (`event_published`) en la clave de
envío y se elimina el intent. Un fallo entre ack y recibo repite el evento;
entre recibo y eliminación solo repite limpieza. `eventId=messageId` identifica
el mismo `dm.created` en todas las entregas. Notifications ya deduplica por evento
y mensaje; chat deduplica el evento y los clientes identifican mensajes por ID.

## Consecuencias y límites

El ack HTTP significa mensaje, bandejas y recuperación guardados; no significa
que el destinatario ya lo recibió o leyó. Las fallas temporales se recuperan
sin reenvío del cliente. Una respuesta HTTP fallida después del intent es ambigua:
el envío puede completarse y debe reintentarse con el mismo `clientMsgId`.

Se agregan escrituras de Cassandra, un LWT de intent, una conexión AMQP y un relay
automático. Los pendientes no vencen: se debe mantener capacidad de almacenamiento
y recuperar las dependencias. Las garantías suponen la persistencia de Cassandra
y de las colas RabbitMQ; no cubren pérdida permanente de esos volúmenes.

La migración es aditiva y automática. No hay scan del historial ni recuperación
retroactiva de eventos perdidos por versiones anteriores; reintentar una clave
antigua sin recibo puede emitir el evento con su ID estable y los consumidores
deduplican por mensaje.
