import { Router } from "express";
import jwt from "jsonwebtoken";

import { config } from "../config/index.js";
import { searchMessages, SearchError } from "../data/search.js";
import { isTokenRevoked } from "../infra/revocation.js";
import { loggerFor } from "../logging/logger.js";
import { UUID_RE } from "../validation.js";

const logger = loggerFor("search-http");

export function createSearchRouter(): Router {
  const router = Router();
  router.get("/messages/search", async (req, res) => {
    try {
      const authorization = req.header("authorization");
      let userId: string;
      try {
        if (!authorization?.startsWith("Bearer ")) throw new Error();
        const payload = jwt.verify(authorization.slice(7), config.jwtSecret, {
          algorithms: ["HS256"],
        });
        if (
          typeof payload === "string" ||
          payload.type !== "access" ||
          typeof payload.sub !== "string" ||
          !UUID_RE.test(payload.sub) ||
          (await isTokenRevoked(payload.sub, payload.iat))
        )
          throw new Error();
        userId = payload.sub.toLowerCase();
      } catch {
        throw new SearchError(
          401,
          "unauthorized",
          "a valid access token is required",
        );
      }
      const query = new URL(req.originalUrl, "http://localhost").searchParams;
      const allowed = ["serverId", "q", "authorId", "limit", "cursor"];
      for (const key of query.keys()) {
        if (!allowed.includes(key) || query.getAll(key).length !== 1) {
          throw new SearchError(
            400,
            "invalid_query",
            "query fields must be single values",
          );
        }
      }
      const serverId = query.get("serverId")?.toLowerCase();
      const q = query.has("q") ? query.get("q")!.trim() : undefined;
      const authorId = query.get("authorId")?.toLowerCase();
      const limit = query.get("limit") ?? "25";
      if (
        !serverId ||
        !UUID_RE.test(serverId) ||
        (q !== undefined && (!q || q.length > 200)) ||
        (authorId !== undefined && !UUID_RE.test(authorId)) ||
        (!q && !authorId) ||
        !/^\d+$/.test(limit) ||
        Number(limit) < 1 ||
        Number(limit) > 100 ||
        (query.has("cursor") && !query.get("cursor"))
      ) {
        throw new SearchError(
          400,
          "invalid_query",
          "provide a serverId and text or author filter",
        );
      }
      const page = await searchMessages(
        {
          serverId,
          q,
          authorId,
          limit: Number(limit),
          cursor: query.get("cursor") ?? undefined,
        },
        userId,
      );
      res.setHeader("Cache-Control", "private, no-store");
      res.json(page);
    } catch (error) {
      if (error instanceof SearchError) {
        res
          .status(error.status)
          .json({ error: { code: error.code, message: error.message } });
        return;
      }
      logger.error({ err: error }, "message search failed");
      res
        .status(503)
        .json({
          error: {
            code: "search_unavailable",
            message: "search is unavailable",
          },
        });
    }
  });
  return router;
}
