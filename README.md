# discordia-messaging

## Base de datos (Cassandra)

El schema (keyspace + tablas) vive en [`db/schema.cql`](db/schema.cql) y sigue
[ADR-0002](docs/adr/ADR-0002-mensajeria-cassandra.md).

Para aplicarlo:

```bash
docker compose up -d cassandra
npm run db:migrate
```
