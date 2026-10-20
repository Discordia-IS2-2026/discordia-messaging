# discordia-messaging

La búsqueda por texto y autor de los canales de un servidor está documentada en
[el contrato de búsqueda](docs/contracts/message-search.contract.md), incluyendo
la migración y carga del índice del historial existente.

Los endpoints y el tiempo real de mensajes directos están documentados en
[el contrato y la prueba manual](docs/contracts/direct-messages.contract.md).

## Base de datos (Cassandra)

El schema (keyspace + tablas) vive en [`db/schema.cql`](db/schema.cql) y sigue
[ADR-0002](docs/adr/ADR-0002-mensajeria-cassandra.md).

En una base creada antes de incorporar menciones, comprobar si existe la columna
`mentions` en `messages_by_channel` y, solo si falta, ejecutar una vez en `cqlsh`:

```cql
ALTER TABLE discordia_messaging.messages_by_channel ADD mentions set<uuid>;
```

`CREATE TABLE IF NOT EXISTS` no agrega columnas a tablas existentes. Esta
actualización conserva el historial; no hace falta borrar los volúmenes.

Para aplicarlo:

```bash
docker compose up -d cassandra
npm run db:migrate
```

### Actualizar una keyspace existente (CA2/CA3)

`db/schema.cql` usa `CREATE TABLE IF NOT EXISTS`: en una keyspace ya creada **no
agrega columnas nuevas**. Si tu Cassandra es anterior a CA2/CA3, aplicá una vez
los `ALTER` de `mentioned_roles` y `mentions_everyone`:

```bash
docker compose exec -T cassandra cqlsh -e \
  "ALTER TABLE discordia_messaging.messages_by_channel ADD mentioned_roles set<uuid>;"
docker compose exec -T cassandra cqlsh -e \
  "ALTER TABLE discordia_messaging.messages_by_channel ADD mentions_everyone boolean;"
```

Sin esto, el historial falla con `Undefined column name mentioned_roles` o
`Undefined column name mentions_everyone`.

## Tests

Los tests usan [Vitest](https://vitest.dev) con mocks de memoria (no requieren Cassandra, RabbitMQ ni Redis corriendo).

```bash
npm test              # correr la suite completa
npm run test:coverage # suite + reporte de cobertura (gate ≥ 70%)
npx vitest run src/data/history.test.ts  # correr un archivo puntual
```

- Las rutas HTTP se prueban contra `createApp()` con `supertest`, mockeando la capa de datos y la membresía (ver `src/http/server.test.ts`).
- Los flujos de datos/TU se prueban mockeando `getCassandraClient()` y verificando las queries emitidas (ver `src/data/history.test.ts`, `src/data/messages.test.ts`).
- La verificación de membresía se prueba mockeando `fetch` (ver `src/infra/membership.test.ts`).
- El CI corre `npm test` + `npm run test:coverage` en cada push a `main`/`dev` y en cada PR.
