# Búsqueda de mensajes de servidor

Estado: implementado en `feat/search-messages` de Messaging, Web y Mobile.
Requiere aplicar el esquema aditivo y cargar el índice del historial existente.

## Alcance

Buscar mensajes de los canales accesibles de un servidor. No incluye mensajes
directos. Messaging resuelve la búsqueda y Servers sigue siendo la autoridad de
membresías y acceso a canales. Gateway autentica al usuario y deriva `/messages`
a Messaging; esa ruta ya existe en Gateway.

## Endpoint

`GET /messages/search`

Los clientes llaman al Gateway con `Authorization: Bearer <access_token>`.
Messaging valida directamente el JWT access HS256, su expiración y revocación.
La identidad nunca se toma de `authorId` ni de `x-user-id` enviado por el cliente.
`authorId` solo filtra el autor de los mensajes buscados. El servicio consulta
Servers con la identidad verificada; no usa `SKIP_MEMBERSHIP_CHECK` para búsqueda.

| Parámetro | Regla |
| --- | --- |
| `serverId` | UUID obligatorio; limita la búsqueda a un servidor. |
| `q` | Texto opcional, recortado, entre 1 y 200 caracteres si se envía. |
| `authorId` | UUID opcional del autor de los mensajes. |
| `limit` | Entero entre 1 y 100; por defecto 25. |
| `cursor` | Cursor opaco opcional de la siguiente página. |

Debe enviarse al menos `q` o `authorId`. Al enviar ambos, se combinan con AND.
Se rechazan parámetros repetidos o estructurados en lugar de valores simples.
Un cursor inválido, o utilizado con otro servidor o filtros, produce `400`.

Ejemplos:

```http
GET /messages/search?serverId=<uuid>&q=entrega
GET /messages/search?serverId=<uuid>&authorId=<uuid>
GET /messages/search?serverId=<uuid>&q=entrega&authorId=<uuid>&limit=25
```

La coincidencia de texto es literal, parcial y sin distinguir mayúsculas de
minúsculas. Por ejemplo, `entrega` encuentra `La entrega es mañana`. No se
interpretan expresiones regulares ni operadores enviados por el cliente.

## Respuesta

`200 OK`, ordenada de más reciente a más antiguo, con desempate estable por
identificador del mensaje. Cada elemento contiene `messageId`, `channelId`,
`authorId`, `content`, `edited` y `createdAt`.

El envelope es `{ "items": [...], "nextCursor": "..." }`. `nextCursor` es `null`
cuando termina la búsqueda. No se promete un conteo total de coincidencias.

Sin coincidencias, se devuelve `200 OK`:

```json
{
  "items": [],
  "nextCursor": null
}
```

No encontrar resultados es una respuesta normal. Un fallo de dependencias debe
informarse como fallo y nunca convertirse en una lista vacía.

## Permisos y vigencia de los resultados

- Consultar a Servers los canales accesibles por el solicitante en ese servidor.
  No aceptar una lista de canales autorizados enviada por el cliente.
- Aplicar esa restricción en cada página. Un cursor no conserva permisos después
  de que un usuario pierde su membresía.
- Rechazar la consulta sin identidad o sin membresía. Si Servers no responde,
  fallar de forma cerrada, sin devolver mensajes.
- Excluir mensajes borrados y canales eliminados. Una proyección de búsqueda no
  autoriza por sí misma a mostrar contenido: validar los candidatos contra los
  datos vigentes antes de devolverlos, incluyendo el texto tras una edición.
- No devolver resultados de otros servidores ni conversaciones privadas.

## Almacenamiento y paginación

Se agregan `message_search_buckets` y `message_search_postings` en Cassandra.
El índice de n-gramas de uno, dos y tres caracteres permite coincidencias
parciales literales, incluso de una letra; también hay una clave por autor.
Las particiones se limitan a canal, mes y clave de búsqueda. No se usa
`ALLOW FILTERING`, otro motor ni un escaneo del historial en las consultas.

Los envíos indexan antes de responder; un reintento repara el índice si falló
después de persistir el mensaje. Las ediciones agregan los términos nuevos antes
de confirmar el cambio. Los términos anteriores se conservan para tolerar
ediciones simultáneas y backfills: el contenido, autor y flag deleted siempre se
validan contra el mensaje vigente, por lo que un término obsoleto no devuelve
contenido anterior. El índice aumenta almacenamiento y escrituras por mensaje;
eliminar físicamente términos obsoletos requiere mantenimiento posterior.

El listado `GET /servers/{serverId}/channels` solo aporta los metadatos: no
autoriza acceso al contenido. Al empezar y antes de responder cada página se
consulta también `GET /internal/channels/{channelId}/membership?userId={userId}`
por cada canal de texto no borrado. La identidad es la del JWT de quien busca,
nunca el filtro `authorId`. Se exige `allowed: true`, `VIEW_CHANNEL` en los
permisos efectivos, tipo `TEXT` y el mismo `serverId`. Esta verificación se
mantiene incluso con `SKIP_MEMBERSHIP_CHECK=true`; no se cachea entre páginas.

Se realizan hasta diez comprobaciones de permisos simultáneas y se envía
`X-Internal-Token` si está configurado. Un canal que responde 403/404 se excluye;
errores de red, respuestas incompatibles u otros errores de Servers devuelven
503, sin mostrar contenido que no se pudo autorizar.

Los cursores llevan HMAC y están vinculados al usuario, servidor y filtros.
Se examinan hasta 500 candidatos por petición. Una página puede estar vacía con
`nextCursor` si todavía hay candidatos: Web y Mobile continúan automáticamente
antes de mostrar que no hay resultados. El orden es fecha descendente, con
desempate por el identificador textual del mensaje.

## Puesta en marcha

Mantener `JWT_SECRET` compartido y `SERVERS_SERVICE_URL=http://servers:4020`
en Messaging. Gateway ya deriva `/messages`; no requiere cambios.

Desde Infra, usando el mismo archivo Compose del despliegue:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs messaging-search-backfill
```

Ambos Compose incluyen `messaging-search-backfill`, que espera a la migración y
ejecuta el job con `--once`. La tabla `message_search_jobs` registra el éxito por
base de datos; los arranques posteriores lo omiten, incluso si se recrea el
contenedor. Si falla, no registra éxito y reintenta hasta tres veces. El backend
no espera a que termine. `Exited (0)` es el resultado esperado del job.

Para forzar una nueva carga después de importar historial, omitir `--once`:

```bash
docker compose -f docker-compose.prod.yml run --rm messaging-search-backfill node dist/jobs/backfill-search.js
```

En desarrollo también se puede usar `npm run search:backfill` desde Messaging.
El trabajo recorre el historial en páginas de 100 filas, sin cargarlo completo
en memoria. Puede ejecutarse nuevamente y convivir con envíos, ediciones y
borrados. Hasta completarlo, los mensajes anteriores aún no indexados no aparecen.

### Prueba local

Usar `feat/search-messages` en Messaging, Web y Mobile. Gateway puede conservar
`dev`, ya que su ruta `/messages` incluye la búsqueda. Se necesita Docker iniciado
y los repositorios requeridos por el Compose local, incluido Notifications. Voz
es opcional y no interviene en esta funcionalidad.

Desde Infra, con el `.env` ya configurado:

```bash
docker compose -f docker-compose.yml up -d --build
docker compose -f docker-compose.yml logs messaging-search-backfill
docker compose -f docker-compose.yml ps -a
```

Si se usa `.env.local`, agregar `--env-file .env.local` después de `docker compose`
en cada comando. No hace falta vaciar Cassandra ni borrar volúmenes.

Iniciar Web con `npm run dev` desde su repositorio y la API apuntando al Gateway
local (`http://localhost:3000`). Para Mobile, iniciar `npm run start` desde su
repositorio y usar `EXPO_PUBLIC_API_URL` con la IP accesible desde el dispositivo.

Publicar Web desde `feat/search-messages` y reconstruir Mobile con el core de esa
misma rama. En Web, usar el buscador superior «Buscar mensajes» dentro de un
servidor o canal y presionar Enter o la lupa. La lupa sin texto permite buscar
solo por autor. El alcance sigue siendo el servidor abierto; cambiar de servidor
limpia la consulta. «Cerrar búsqueda» vuelve al canal o servidor anterior.
En Mobile, pulsar «Buscar mensajes» desde el servidor o «Buscar» desde un canal.
El autor se elige por nombre desde la lista de miembros; se puede combinar con
texto o buscar solo por autor. La búsqueda no incluye conversaciones privadas.

## Verificación manual

1. Con dos cuentas de un servidor, enviar mensajes en dos canales de texto.
2. Buscar un fragmento, incluyendo cambios de mayúsculas: aparecen ambos canales.
3. Elegir un autor, sin texto y luego combinado con texto: solo aparecen sus mensajes.
4. Buscar un término inexistente: se muestra «No se encontraron mensajes».
5. Editar y borrar mensajes: el contenido anterior y los borrados dejan de aparecer.
6. Repetir después de abandonar el servidor: la API rechaza la consulta, incluso
   usando un cursor anterior. Una cuenta ajena no puede consultar ese servidor.
