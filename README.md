# discordia-messaging

La búsqueda por texto y autor de los canales de un servidor está documentada en
[el contrato de búsqueda](docs/contracts/message-search.contract.md), incluyendo
la migración y carga del índice del historial existente.

Los endpoints y el tiempo real de mensajes directos están documentados en
[el contrato y la prueba manual](docs/contracts/direct-messages.contract.md).
Los nuevos MD guardan publicaciones pendientes en Cassandra y las recuperan
automáticamente ante fallas de RabbitMQ o reinicios, con confirmación del broker
e identificadores estables; ver [ADR 0004](docs/adr/ADR-0004-durable-direct-events.md).

## Base de datos (Cassandra)

El schema (keyspace + tablas) vive en [`db/schema.cql`](db/schema.cql) y sigue
[ADR-0002](docs/adr/ADR-0002-mensajeria-cassandra.md). Los cambios sobre tablas
existentes van como migraciones numeradas en [`db/migrations/`](db/migrations/).

**El servicio aplica el schema y las migraciones pendientes solo, al arrancar**,
antes de levantar HTTP, WebSocket y los consumers, y las registra en
`schema_migrations`. Bases viejas (por ejemplo, sin las columnas de menciones)
se actualizan solas, sin borrar volúmenes. Reglas y detalles en
[`db/README.md`](db/README.md): todo cambio a una tabla existente es una
migración nueva y nunca se edita una migración ya mergeada.

`npm run db:migrate` (`cqlsh -f /db/schema.cql`) sigue sirviendo para crear las
tablas a mano en un Cassandra recién levantado, pero no aplica migraciones.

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
