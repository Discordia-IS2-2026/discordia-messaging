import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getConnectedHosts: vi.fn(),
  pingRabbitMQ: vi.fn(),
  redisPing: vi.fn(),
}));

vi.mock("../infra/cassandra.js", () => ({
  getCassandraClient: () => ({
    getState: () => ({ getConnectedHosts: mocks.getConnectedHosts }),
  }),
}));

vi.mock("../infra/rabbitmq.js", () => ({
  pingRabbitMQ: mocks.pingRabbitMQ,
}));

vi.mock("../infra/redis.js", () => ({
  getRedisPubClient: () => ({ ping: mocks.redisPing }),
}));

const { createHealthServer, defaultDependencyChecks } =
  await import("./health.js");

const ok = async (): Promise<void> => undefined;
const fail = async (): Promise<void> => {
  throw new Error("down");
};

describe("health server", () => {
  describe("GET /livez", () => {
    it("responde 200 sin correr los checks de dependencias", async () => {
      const cassandra = vi.fn(ok);

      const res = await request(createHealthServer({ cassandra })).get(
        "/livez",
      );

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "ok" });
      expect(cassandra).not.toHaveBeenCalled();
    });
  });

  describe("GET /readyz", () => {
    it("responde 200 cuando Cassandra, RabbitMQ y Redis responden", async () => {
      const server = createHealthServer({
        cassandra: ok,
        rabbitmq: ok,
        redis: ok,
      });

      const res = await request(server).get("/readyz");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "ok",
        checks: { cassandra: "ok", rabbitmq: "ok", redis: "ok" },
      });
    });

    it.each(["cassandra", "rabbitmq", "redis"] as const)(
      "responde 503 e indica la dependencia caída cuando falla %s",
      async (down) => {
        const checks = { cassandra: ok, rabbitmq: ok, redis: ok, [down]: fail };

        const res = await request(createHealthServer(checks)).get("/readyz");

        expect(res.status).toBe(503);
        expect(res.body.status).toBe("unavailable");
        expect(res.body.reason).toBe(`unavailable: ${down}`);
        expect(res.body.checks[down]).toBe("unavailable");
        for (const name of ["cassandra", "rabbitmq", "redis"].filter(
          (n) => n !== down,
        )) {
          expect(res.body.checks[name]).toBe("ok");
        }
      },
    );

    it("lista todas las dependencias caídas", async () => {
      const server = createHealthServer({
        cassandra: ok,
        rabbitmq: fail,
        redis: fail,
      });

      const res = await request(server).get("/readyz");

      expect(res.status).toBe(503);
      expect(res.body.reason).toBe("unavailable: rabbitmq, redis");
    });

    it("marca como caída una dependencia que no responde dentro del timeout", async () => {
      const hang = () => new Promise<never>(() => undefined);
      const server = createHealthServer(
        { cassandra: ok, rabbitmq: ok, redis: hang },
        50,
      );

      const res = await request(server).get("/readyz");

      expect(res.status).toBe(503);
      expect(res.body.checks).toEqual({
        cassandra: "ok",
        rabbitmq: "ok",
        redis: "unavailable",
      });
    });

    it("marca como caída una dependencia cuyo check tira sincrónicamente", async () => {
      const throwsSync = (): Promise<unknown> => {
        throw new Error("not initialized");
      };
      const server = createHealthServer({
        cassandra: throwsSync,
        rabbitmq: ok,
        redis: ok,
      });

      const res = await request(server).get("/readyz");

      expect(res.status).toBe(503);
      expect(res.body.checks.cassandra).toBe("unavailable");
    });
  });

  it("responde 404 para otras rutas", async () => {
    const res = await request(createHealthServer({})).get("/nope");

    expect(res.status).toBe(404);
  });
});

describe("defaultDependencyChecks", () => {
  beforeEach(() => {
    mocks.getConnectedHosts.mockReset();
    mocks.pingRabbitMQ.mockReset();
    mocks.redisPing.mockReset();
  });

  it("cassandra: ok con al menos un host conectado", async () => {
    mocks.getConnectedHosts.mockReturnValue(["127.0.0.1:9042"]);

    await expect(defaultDependencyChecks.cassandra()).resolves.toBeUndefined();
  });

  it("cassandra: falla sin hosts conectados", async () => {
    mocks.getConnectedHosts.mockReturnValue([]);

    await expect(defaultDependencyChecks.cassandra()).rejects.toThrow(
      "no connected Cassandra hosts",
    );
  });

  it("rabbitmq: delega en pingRabbitMQ y propaga su error", async () => {
    mocks.pingRabbitMQ.mockResolvedValueOnce(undefined);
    await expect(defaultDependencyChecks.rabbitmq()).resolves.toBeUndefined();

    mocks.pingRabbitMQ.mockRejectedValueOnce(
      new Error("RabbitMQ is not connected"),
    );
    await expect(defaultDependencyChecks.rabbitmq()).rejects.toThrow(
      "RabbitMQ is not connected",
    );
  });

  it("redis: hace PING con el cliente pub y propaga su error", async () => {
    mocks.redisPing.mockResolvedValueOnce("PONG");
    await expect(defaultDependencyChecks.redis()).resolves.toBe("PONG");

    mocks.redisPing.mockRejectedValueOnce(new Error("connection refused"));
    await expect(defaultDependencyChecks.redis()).rejects.toThrow(
      "connection refused",
    );
  });
});
