# discordia-messaging

Los endpoints y el tiempo real de mensajes directos están documentados en
[el contrato y la prueba manual](docs/contracts/direct-messages.contract.md).

## Base de datos (Cassandra)

El schema (keyspace + tablas) vive en [`db/schema.cql`](db/schema.cql) y sigue
[ADR-0002](docs/adr/ADR-0002-mensajeria-cassandra.md).

Para aplicarlo:

```bash
docker compose up -d cassandra
npm run db:migrate
```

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
