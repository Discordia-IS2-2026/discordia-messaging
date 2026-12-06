# ADR 0005: autorización condicional de emojis externos mediante Billing

Estado: implementado y verificado localmente; despliegue pendiente.
Fecha: 2026-12-06.

## Contexto

El selector de emojis restringe su uso fuera del servidor de origen a usuarios
Premium, pero Messaging no impone esa condición. Se puede eludir el selector
escribiendo tokens, llamando REST directamente, editando, reenviando o pulsando
una reacción existente. Los reenvíos omiten además la validación actual de emojis.

Servers es propietario de los emojis y de la pertenencia a los servidores.
Billing es propietario de los períodos Premium pagados. Messaging autoriza las
operaciones sobre mensajes y reacciones. Los clientes y las cachés de presentación
no son fuentes de autorización.

Se elige una consulta síncrona condicional a Billing. No se implementará una
proyección de Premium en Messaging ni se completará el Outbox de Billing como
parte de esta corrección. La comunicación asincrónica sigue siendo la opción por
defecto para eventos y proyecciones; esta consulta es una excepción deliberada.

## Decisión y política

Centralizar la política en `src/infra/custom-emojis.ts`, compartida por los
handlers de canales y DMs. Mantener las funciones puras de tokens en
`src/data/custom-emojis.ts` y agregar un cliente pequeño de beneficios de Billing.

| Operación nueva | Servers | Billing | Resultado |
| --- | --- | --- | --- |
| Texto sin tokens personalizados, Unicode o GIF del buscador | Sin lookup de emojis | Nunca | Comportamiento actual |
| Emoji activo del servidor destino, autor miembro del origen | Lookup actual | Nunca | Permitido |
| Emoji activo de otro servidor, autor miembro del origen | Lookup actual | Una consulta por operación | Requiere Premium vigente |
| Emoji activo en un DM, autor miembro del origen | Lookup actual | Una consulta por operación | Requiere Premium vigente |
| Emoji eliminado, origen suspendido o autor sin acceso al origen | Lookup actual | Nunca por ese emoji | Texto: `:nombre:`; reacción: `422 unknown_emoji` |
| Lectura del historial o eliminación de una reacción | Sin nueva autorización de emojis | Nunca | Comportamiento actual |

Premium no otorga acceso al servidor de origen. En un mensaje mixto basta un emoji
utilizable externo para requerir Premium. Si falta Premium se rechaza toda la
operación; no se guarda parcialmente. Se conserva el fallback actual a texto para
emojis que Servers excluye. Una respuesta inválida de Servers es un error de
dependencia, no una lista vacía.

## Contratos y límites de confianza

Reutilizar sin modificar los endpoints de los servicios propietarios:

- Servers: `GET /internal/emojis?ids={csv}&userId={actor}` devuelve
  `{ emojis: [{ id, serverId, name, animated }] }`. `findUsable` ya excluye emojis
  eliminados, servidores suspendidos y orígenes sin pertenencia o propiedad.
- Servers: la consulta existente de membresía del canal destino ya devuelve
  `serverId`. Usar ese valor, nunca un servidor declarado en el body.
- Billing: `GET /billing/me/premium/benefits` devuelve
  `{ data: { active: boolean, validUntil: string | null } }`. Este contrato consulta
  períodos acreditados, no el estado de renovación de la suscripción ni Mercado
  Pago. Una renovación cancelada puede conservar cobertura pagada vigente.

Extender el tipo local `UsableEmoji` con `serverId` obligatorio y validar la
respuesta completa: UUIDs de emoji y servidor, nombre compatible con el formato
del token, booleano `animated`, IDs solicitados y ausencia de duplicados ambiguos.
Normalizar UUIDs para comparar. No descartar silenciosamente filas inválidas.
No agregar campos al contrato remoto: `serverId` ya existe en el DTO de Servers.

La API del autorizador recibe un destino explícito discriminado:
`{ kind: 'channel', serverId }` o `{ kind: 'direct' }`. Si una operación con
emojis en un canal no dispone de un `serverId` válido desde la membresía,
responder `503 emoji_lookup_unavailable`; no inferir que es local o un DM.

El actor proviene de la autenticación existente: contexto autenticado de canales
y JWT validado en DMs. El cliente de Billing construye `x-user-id` con ese actor;
no reenvía un `x-user-id` enviado por el consumidor. Usar la URL privada de Billing,
`Accept: application/json` y el token interno. No se necesita reenviar un JWT para
este contrato. La verificación previa detectó que Billing solo confiaba en
`x-user-id`: ahora el endpoint comprueba `x-internal-token` mediante comparación
de tiempo constante cuando está configurado. Gateway y Media ya lo envían.
Messaging rechaza la consulta si no tiene URL configurada. `INTERNAL_SERVICE_TOKEN`
es opcional, como en los otros microservicios: si está ausente o vacío, omite el
header y sigue verificando Premium con Billing. Sin secreto en Billing, la
comunicación confía en la red privada; si Billing lo configura, los consumidores
deben enviar el mismo token. Un 401 nunca habilita Premium: se devuelve 503.
Mantener Billing privado y la eliminación/inyección de identidad en Gateway.

## Algoritmo y resiliencia

1. Validar forma, autenticación, acceso al destino y permisos existentes. Para
   reenvíos, cargar el original mediante `loadForwardSource`, que valida acceso al
   origen del mensaje. Esa lectura no reemplaza la pertenencia al origen del emoji.
2. Extraer IDs de nuevos usos del texto que se va a guardar, incluidos reenvíos.
   En ediciones, comparar contra el contenido persistido después de validar
   autoría: conservar hasta la cantidad original de apariciones de cada token
   exacto. Cambiar nombre, animación, ID o agregar otra aparición es un nuevo uso.
   Sin tokens, retornar inmediatamente sin consultar Servers por emojis ni Billing.
3. Consultar Servers una vez con los IDs únicos y el actor. Para reacciones,
   conservar además la comparación exacta con el token canónico. Aplicar las
   reglas actuales para tokens desconocidos/no utilizables antes de determinar
   si se necesita Premium.
4. Si todos los emojis utilizables son del servidor destino, terminar sin Billing.
   En DMs, cualquier emoji utilizable requiere Premium. Para varios externos,
   consultar beneficios una sola vez, no por emoji.
5. Exigir un HTTP 200 y una respuesta de beneficios válida. `active: true` requiere
   un `validUntil` ISO UTC válido y futuro, en el formato `Date.toISOString()` que
   emite Billing; `active: false` con `validUntil: null`
   significa sin Premium. Un resultado activo que venció durante la consulta se
   rechaza como cobertura vencida. Tipos incorrectos, fechas inválidas o campos
   incoherentes son error de dependencia. No convertir errores en Premium inactivo.
6. Autorizar antes de copiar adjuntos de reenvío, reclamar una clave de envío,
   persistir mensajes/reacciones o publicar eventos. Conservar las validaciones
   actuales de adjuntos, GIFs, palabras bloqueadas, propiedad, bloqueos y permisos.

Reutilizar el patrón HTTP de `HttpBoostCharger` de Servers: `fetch` inyectable,
`AbortSignal.timeout`, `redirect: 'error'`, validación de respuesta y error de
dependencia explícito. Reutilizar el contrato que ya consume Media; no copiar su
fallback que trata una falla de Billing como usuario estándar.

Agregar a Messaging `BILLING_SERVICE_URL` y `BILLING_TIMEOUT_MS` (2000 ms por
defecto, entero positivo). El timeout cubre también la lectura del cuerpo. No
agregar reintentos automáticos, caché compartida ni circuit breaker para este fix:
evitar amplificación y permisos obsoletos. Mantener el timeout actual de Servers
(5000 ms); una operación externa puede acumular ambas latencias y las demás
dependencias existentes. Documentar y observar ese costo.

La inspección de Messaging y Gateway confirmó que no existe un circuit breaker
HTTP implementado reutilizable (el documento de Gateway lo marca pendiente).
Se reutiliza el mecanismo `AbortSignal.timeout` existente, sin agregar otro patrón.

La configuración de producción advertía que activar el secreto compartido rompía
membresía y menciones: esos clientes de Messaging no enviaban el token. Se agregó
el header a ambas consultas existentes (también sin seguir redirects), con pruebas
específicas, para habilitar autenticación sin romper mensajes normales.

La URL ausente se detecta únicamente al necesitar Premium. No condicionar el
arranque, readiness global, rutas normales ni `depends_on` con salud obligatoria
a Billing. Configurar su URL privada en los manifests de despliegue pertinentes.
`SKIP_MEMBERSHIP_CHECK` no puede conceder autorización: conservar el comportamiento
actual que no devuelve emojis utilizables en ese modo.

La autorización es puntual, anterior a la escritura. No hay transacción distribuida
entre Servers, Billing y Cassandra: puede vencer Premium, eliminarse un emoji o
cambiar una membresía después de la consulta. No introducir locks distribuidos;
verificar la vigencia al decidir y mantener relojes sincronizados. Los envíos ya
aceptados y registrados para recuperación no se reautorizan en el relay.

## Entradas y preservación del historial

| Entrada en Messaging | Integración prevista |
| --- | --- |
| `POST /channels/:channelId/messages` | Texto propio, respuesta y texto reenviado pasan por la misma política con el servidor destino autenticado |
| `PATCH /channels/:channelId/messages/:messageId` | Preservar apariciones históricas exactas; autorizar nuevos usos |
| `PUT /channels/:channelId/messages/:messageId/reactions/:emoji` | Validar token, pertenencia y Premium condicional antes de agregar |
| `POST /direct-messages` | Usar el handler compartido de envío con destino DM |
| `POST /direct-conversations/:conversationId/messages` | Mismo handler; conservar comprobación de participantes |
| `PATCH /direct-conversations/:conversationId/messages/:messageId` | Validar contenido editado con destino DM y propiedad existente |
| `PUT /direct-conversations/:conversationId/messages/:messageId/reactions/:emoji` | Misma política de reacción con destino DM |

Los reenvíos son nuevas operaciones: retirar su excepción actual tanto en canales
como en DMs. En DMs cambiar el orden actual de `copyForwardAttachments` para
autorizar primero. Normalizar el texto de la copia; nunca modificar el original.
Conservar la limpieza de copias ante errores o replay.

No reescribir mensajes históricos ni eliminar reacciones existentes al vencer
Premium o eliminar un emoji. Mantener resolución histórica de emojis eliminados.
Una edición puede conservar los emojis del body persistido aun con Premium
vencido, sin pertenencia actual al origen o con el emoji eliminado; no requiere
lookup para esas apariciones. Las apariciones adicionales se autorizan y, si
Servers las excluye, pasan a texto. La capa de datos entrega el contenido previo
al callback de autorización después de verificar autoría y editabilidad, antes
de cualquier escritura o indexación. No se toma contenido histórico del cliente.
Los
snapshots históricos de respuestas no conceden permiso para insertar tokens en
el cuerpo nuevo. Eliminar una reacción propia sigue permitido sin Premium ni
lookup, incluso para emojis eliminados.

Las encuestas y componentes de botones actuales muestran sus textos como texto
plano; no incorporar soporte de tokens personalizados a esos campos. Mantener sus
validaciones actuales y comprobar esta premisa en pruebas. Unicode y GIFs del
buscador no son tokens personalizados; un emoji personalizado animado sí lo es.

Los sockets actuales autentican conexiones, gestionan salas/typing y distribuyen
eventos; no exponen comandos de envío, edición o reacción. No consultar Billing
en conexión, fanout ni consumidores RabbitMQ. Toda futura entrada de escritura
deberá usar el mismo autorizador antes de persistir.

## Errores, reintentos y observabilidad

- `403 premium_required`: emoji externo utilizable, cobertura ausente o vencida.
- `503 premium_verification_unavailable`: timeout, red, redirect, HTTP no 200,
  respuesta inválida de Billing o URL no configurada. No guardar ni copiar.
- Conservar `503 emoji_lookup_unavailable`, `422 unknown_emoji` en reacciones y
  los errores previos de permisos/propiedad. No exponer en errores detalles del
  pago, email, credenciales ni el contenido del mensaje.

Conservar `clientMsgId`, LWT, conflictos y recuperación existentes. El control se
ejecuta antes de entrar a la persistencia: un reintento HTTP puede recibir 403/503
si cambió la cobertura o la disponibilidad, aunque un intento anterior se haya
aceptado. Eso no revoca ni duplica el mensaje anterior; ante una respuesta ambigua
el cliente conserva la misma clave y consulta historial. No agregar un atajo de
replay que pueda saltar acceso al destino o reutilizar claves de otro usuario.
La recuperación durable de DMs del ADR 0004 termina operaciones ya aceptadas sin
volver a llamar a Billing. No cambiar esos intents ni el publisher.

Los clientes web/mobile deben conservar borrador y rollback optimista al rechazar
envío, edición o reacción. Presentar 403 como requisito Premium y 503 como falla
temporal con reintento; no mostrar upsell ante una caída de Billing. Los chips de
reacciones existentes quedan protegidos por backend aunque no pasen por picker.

Registrar el contexto del módulo Premium, duración, HTTP y motivo estable
(`inactive`, `expired`, `timeout`, `invalid_response`, `not_configured`). No texto,
tokens de emojis, headers,
cuerpos de Billing, emails ni URLs con query. Diferenciar `not_required` de
`verified` para demostrar que el tráfico local no consulta Billing. No usar IDs
de usuarios como etiquetas de métricas.

## Implementación realizada según el plan

1. En Messaging, extender `src/data/custom-emojis.ts`; agregar
   `src/infra/premium.ts` y sus pruebas con cliente HTTP inyectable. Configurar
   URL/timeout en `src/config/index.ts` y `.env.example`.
2. Centralizar decisión y errores en `src/infra/custom-emojis.ts`, conservando
   normalización canónica, fallback y camino sin tokens. Ampliar pruebas puras y
   del cliente de Servers para el campo `serverId` y payloads inválidos.
3. Integrar en `src/http/server.ts` y `src/http/direct.ts` para todas las entradas
   de la tabla. Reordenar reenvíos en DMs y mapear errores de forma consistente.
   No modificar persistencia, eventos ni esquema Cassandra.
4. Actualizar `docs/contracts/mensajeria.contract.md` y
   `docs/contracts/direct-messages.contract.md` con política y errores. Agregar
   configuración a `docker-compose.yml` de Messaging y a los manifests aplicables
   de `discordia-infra/docker-compose.yml` y `docker-compose.prod.yml`, sin nueva
   dependencia global de disponibilidad. Verificar conectividad privada.
5. Revisar en web/mobile los wrappers y handlers de envío, edición y reacciones;
   adaptar solo presentación/rollback donde falte, siguiendo sus errores actuales.
   Mantener el picker como ayuda de UX. No usar estado Premium local para autorizar.

Billing agrega la comprobación del token en el endpoint existente; Servers no
requiere cambios. No se agregan endpoints, eventos, tablas ni cambios de dominio.
Reutilizar el patrón del cliente HTTP no implica introducir una librería compartida
entre repositorios. Complejidad media: el cliente es pequeño; la mayor parte del
trabajo es cerrar bypasses y verificar todas las rutas y efectos laterales.

## Plan de pruebas y aceptación

La implementación se verifica con los siguientes casos:

- Pruebas unitarias del autorizador: tokens estáticos/animados, origen local y
  externo, DM, mezcla de orígenes, UUIDs normalizados, membresía ausente, eliminado,
  suspendido, token de reacción no canónico y payloads de Servers malformados.
- Pruebas del cliente Billing: cobertura activa/inactiva, cancelación con período
  vigente, vencimiento durante la respuesta, campos ausentes/null/tipos incorrectos,
  timeout al conectar y al leer cuerpo, error de red, redirects, 401/403/404/429/5xx
  y configuración ausente. Verificar headers derivados del actor y una sola llamada.
- Tests HTTP sobre todas las entradas de la tabla: acceso directo REST, token pegado,
  reenvío canal→canal/canal→DM/DM→canal/DM→DM, reenvío al origen del emoji sin Premium,
  edición que agrega o conserva tokens y reacción desde un chip existente. Incluir
  ausencia de pertenencia al origen aun con Premium y acceso inválido al destino.
- Con Billing caído, afirmar **cero llamadas** para texto normal, Unicode, GIFs y
  emojis propios; los externos elegibles responden 503 y no escriben ni publican.
  En una operación con varios emojis externos afirmar una sola consulta.
- Espiar persistencia, copiado y borrado de adjuntos, reclamación de claves y
  publicación: una denegación no deja efectos laterales. Mantener pruebas de replay,
  conflicto, limpieza de copias y recuperación durable de DMs sin consulta a Billing.
- Preservar historial con emoji eliminado, permitir DELETE de reacción sin lookup,
  verificar fallback en un nuevo reenvío o uso agregado por edición y conservar
  tokens históricos en ediciones y visualización histórica.
  Probar encuestas/botones como texto plano y ausencia de escrituras por sockets.
- En web/mobile verificar borrador, rollback, 403 frente a 503 y que una reacción
  denegada no quede visible solo por actualización optimista.

En Messaging ejecutar `npm run typecheck`, `npm run lint` y `npm test`. Ejecutar
los checks pertinentes de los clientes si cambian y validar los Compose con
`docker compose ... config --quiet`. En integración usar dependencias controladas
y observar número de consultas, errores y efectos persistidos.

Verificación local: 1009 pruebas de Messaging (57 archivos) y 123 de Billing
pasaron, junto con typecheck y lint de ambos repositorios. Incluye HTTP real para
autenticación del endpoint y timeout de headers/cuerpo; handlers REST con dobles
de persistencia/servicios para las siete entradas, cuatro direcciones de reenvío,
caída de Billing, conservación histórica, rechazos sin copias/publicación y
regresión de recuperación durable/WS. También pasaron 10 pruebas de configuración
de producción de Infra, incluyendo token compartido y ausencia de dependencia
de arranque de Messaging respecto de Billing; Compose local pasó `config --quiet`.
No constituye una prueba del deploy ni de
un stack con Cassandra/PostgreSQL/RabbitMQ reales.

Los clientes existentes conservan envíos fallidos para reintentar, hacen rollback
optimista de reacciones en canales (en DMs esperan la respuesta) y propagan el
error de edición sin reemplazar el mensaje.
Se conservan sus flujos genéricos: los mensajes de los nuevos errores distinguen
requisito Premium de falla temporal; no se agrega upsell automático ni código UI.

## Consecuencias y mejora independiente

Una caída de Billing impide nuevos usos externos de emojis elegibles, pero no
mensajes normales ni usos del servidor actual. Servers sigue siendo una dependencia
para autorizar emojis personalizados, como antes. No se alteran validaciones
financieras ni el reconocimiento de pagos; una cobertura mal configurada en
Billing requiere corregirse en su propio flujo.

Completar el Transactional Outbox de Billing queda como mejora arquitectónica
independiente: persistencia transaccional de eventos, relay/publisher con confirms,
reintentos y concurrencia. Una futura proyección de Premium necesitaría además
contratos, orden, idempotencia, expiración y recuperación. Este fix no depende de
esa mejora ni da por entregados eventos que hoy no tienen publicación garantizada.

## Referencias de implementación existente

Inventario del cambio:

- Messaging, ejecución: `src/config/index.ts`, `src/data/custom-emojis.ts`,
  `src/data/messages.ts`, `src/data/direct.ts`, `src/http/server.ts`,
  `src/http/direct.ts`, `src/infra/custom-emojis.ts`, `src/infra/premium.ts`,
  `src/infra/membership.ts` y `src/infra/mentions.ts`.
- Messaging, configuración/documentación: `.env.example`, `docker-compose.yml`,
  ambos contratos de mensajería y este ADR.
- Messaging, pruebas: `src/data/custom-emojis.test.ts`, `src/data/messages.test.ts`,
  `src/data/direct.test.ts`, `src/http/custom-emojis.test.ts`,
  `src/http/server.test.ts`, `src/http/direct.test.ts`, `src/http/forward.test.ts`,
  `src/infra/premium.test.ts`, `src/infra/premium-http.test.ts`,
  `src/infra/membership.test.ts` y `src/infra/mentions.test.ts`.
- Billing: `src/app.ts`, `src/http/identity.ts`,
  `src/modules/premium/premium.openapi.ts`,
  `docs/contracts/premium-subscriptions.md` y `test/premium-benefits-auth.test.ts`.
- Infra: `docker-compose.yml`, `docker-compose.prod.yml`, `.env.prod.example` y
  `test/billing-production.test.mjs`.

Fuentes reutilizadas y revisadas:

- Messaging: `src/infra/custom-emojis.ts`, `src/infra/membership.ts`,
  `src/data/custom-emojis.ts`, `src/http/server.ts`, `src/http/direct.ts`,
  `src/data/direct.ts`, `src/ws/server.ts` y ADR 0004.
- Servers: `src/modules/emojis/emojis.repository.ts`,
  `src/modules/emojis/dtos/emoji-response.dto.ts` y
  `src/modules/boosts/boost-charger.ts`.
- Billing: `src/app.ts`, `src/http/identity.ts`,
  `src/modules/premium/premium.repository.ts` y `premium-periods.ts`.
- Media: `app/premium.py`, consumidor existente del contrato de beneficios.
