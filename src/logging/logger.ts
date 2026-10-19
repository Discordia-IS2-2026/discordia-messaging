import pino, { type Level, type Logger } from "pino";

import { config } from "../config/index.js";

const VALID_LEVELS: ReadonlySet<Level> = new Set([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
]);

const resolveLevel = (raw: string): Level =>
  VALID_LEVELS.has(raw as Level) ? (raw as Level) : "info";

export const rootLogger: Logger = pino({
  level: resolveLevel(config.logLevel),
  redact: {
    paths: [
      "password",
      "*.password",
      "token",
      "*.token",
      "authorization",
      "*.authorization",
      "email",
      "*.email",
    ],
    censor: "[REDACTED]",
  },
});

export const loggerFor = (module: string): Logger =>
  rootLogger.child({ module });
