import http from "node:http";

import { getCassandraClient } from "../infra/cassandra.js";
import { pingRabbitMQ } from "../infra/rabbitmq.js";
import { getRedisPubClient } from "../infra/redis.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("health");

export const DEFAULT_CHECK_TIMEOUT_MS = 2000;

/** Resuelve si la dependencia está alcanzable; rechaza (o no resuelve a tiempo) si no. */
export type DependencyCheck = () => Promise<unknown>;

export type DependencyName = "cassandra" | "rabbitmq" | "redis";

export type DependencyStatus = "ok" | "unavailable";

export const defaultDependencyChecks: Readonly<
  Record<DependencyName, DependencyCheck>
> = {
  cassandra: async () => {
    const connectedHosts = getCassandraClient()
      .getState()
      .getConnectedHosts().length;
    if (connectedHosts === 0) {
      throw new Error("no connected Cassandra hosts");
    }
  },
  rabbitmq: () => pingRabbitMQ(),
  redis: () => getRedisPubClient().ping(),
};

const withTimeout = async (
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const runChecks = async (
  checks: Readonly<Record<string, DependencyCheck>>,
  timeoutMs: number,
): Promise<Record<string, DependencyStatus>> => {
  const results = await Promise.all(
    Object.entries(checks).map(
      async ([name, check]): Promise<[string, DependencyStatus]> => {
        try {
          // Promise.resolve().then(): un check que tira sincrónicamente también cuenta como caído.
          await withTimeout(Promise.resolve().then(check), timeoutMs);
          return [name, "ok"];
        } catch (error) {
          logger.warn(
            { err: error, dependency: name },
            "readyz: dependency check failed",
          );
          return [name, "unavailable"];
        }
      },
    ),
  );
  return Object.fromEntries(results);
};

const sendJson = (
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * Server HTTP mínimo (sin Express) para probes de infraestructura, separado
 * del puerto público de la API (config.healthPort vs config.port).
 */
export const createHealthServer = (
  checks: Readonly<Record<string, DependencyCheck>> = defaultDependencyChecks,
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
): http.Server =>
  http.createServer((req, res) => {
    const path = req.url?.split("?")[0];

    if (req.method === "GET" && path === "/livez") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (req.method === "GET" && path === "/readyz") {
      void runChecks(checks, timeoutMs).then((report) => {
        const failed = Object.keys(report).filter(
          (name) => report[name] !== "ok",
        );
        if (failed.length === 0) {
          sendJson(res, 200, { status: "ok", checks: report });
        } else {
          sendJson(res, 503, {
            status: "unavailable",
            reason: `unavailable: ${failed.join(", ")}`,
            checks: report,
          });
        }
      });
      return;
    }

    sendJson(res, 404, { error: { message: "not found", code: "not_found" } });
  });
