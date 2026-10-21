# Schema de Cassandra

El servicio deja el schema al día **solo, al arrancar**, antes de levantar HTTP,
WebSocket y los consumers (`src/migrations/`). No hace falta correr nada a mano.

## Qué hay acá

| Archivo | Qué es |
| --- | --- |
| `schema.cql` | El **estado completo actual**: keyspace y todas las tablas con todas sus columnas, con `CREATE ... IF NOT EXISTS`. Crea una base nueva desde cero. |
| `migrations/NNNN_nombre.cql` | Cambios **incrementales** sobre bases ya existentes (por ejemplo `ALTER TABLE ... ADD`), numerados y aplicados una sola vez. |

## Qué hace el arranque

1. Crea el keyspace (`CASSANDRA_KEYSPACE`, con la replicación de `schema.cql`) y las
   tablas de control `schema_migrations (version, applied_at, checksum)` y
   `schema_migrations_lock`.
2. Toma un lock (`INSERT ... IF NOT EXISTS USING TTL 120`): si otra instancia está
   migrando, espera (hasta 5 minutos). Si una instancia muere con el lock, el TTL lo libera.
3. Aplica `schema.cql` (idempotente) como baseline.
4. Aplica en orden las migraciones que no están en `schema_migrations` y las registra
   con su checksum. Logs: `migration applied` por versión y un resumen con las
   aplicadas y las salteadas.
5. Libera el lock.

Casos especiales:

- `ALTER TABLE ... ADD` de una columna que ya existe (Cassandra 4.x responde
  "conflicts with an existing column" y 5.x "Column with name '...' already exists")
  se toma como aplicado: hay bases donde las
  columnas se agregaron a mano. Por eso cada `ADD` va en su propia sentencia.
- Si una migración ya aplicada cambió su checksum, el servicio **no arranca** y lo
  loguea (`MigrationChecksumError`). Fines de línea (CRLF/LF) y espacios al final no
  cuentan como cambio.
- Cualquier otro error corta el arranque sin registrar la migración: al reiniciar se
  vuelve a intentar.

## Reglas

1. **Todo cambio a una tabla existente va como migración nueva** en `migrations/`,
   con el número siguiente (`0002_algo.cql`, `0003_...`). Nombre: 4 dígitos, `_`,
   minúsculas, números y `_`.
2. **Además** se actualiza `schema.cql`, para que siga describiendo el estado completo
   (una base nueva sale bien de `schema.cql`, y la migración no le hace nada).
3. **Nunca se edita ni se renumera una migración ya mergeada**: si estaba mal, se
   corrige con otra migración. Editarla cambia su checksum y frena el arranque en
   cada entorno donde ya corrió.
4. Las migraciones tienen que tolerar correr sobre una base creada desde `schema.cql`
   (que ya tiene el cambio): `CREATE ... IF NOT EXISTS`, o un `ADD` por sentencia.
5. Tablas nuevas pueden ir solo en `schema.cql` (`CREATE TABLE IF NOT EXISTS`); una
   migración solo hace falta cuando cambia algo que ya existe.
6. Cassandra no tiene transacciones de DDL: una migración con varias sentencias que
   falla a la mitad queda a medias. Preferí sentencias idempotentes.
