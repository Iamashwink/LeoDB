import express from 'express';
import { verifyJwt } from '../auth/jwt.js';
import { createRequireApiKey } from '../middleware/require-api-key.js';
import {
  assertServiceKeyAuthorized,
  authorizeTablePolicy,
  getAccessRulesMapForProject,
} from '../services/access-rules.js';
import {
  compileDeleteQuery,
  compileInsertQuery,
  compileSelectQuery,
  compileUpdateQuery,
} from '../services/rest-query.js';
import { createSchemaError } from '../services/schema-ddl.js';

function sanitizeRestError(error) {
  if (!error.pgCode) {
    return error.message;
  }
  if (error.status === 409) {
    return 'Conflict with existing record or unique constraint';
  }
  if (error.status === 400) {
    return 'Invalid data value or constraint violation';
  }
  if (error.status === 403) {
    return 'Permission denied';
  }
  if (error.status === 404) {
    return 'Referenced resource does not exist';
  }
  return error.message;
}

function parseEndUserIfPresent(req, _res, next) {
  req.endUser = null;
  req.endUserAuthError = null;

  if (req.apiKey?.type === 'service') {
    return next();
  }

  const authHeader = req.get('authorization');
  if (authHeader === undefined) {
    return next();
  }

  const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(\S+)$/i) : null;
  if (!match) {
    req.endUserAuthError = 'Invalid Authorization header';
    return next();
  }

  const claims = verifyJwt(match[1], req.project.jwt_secret, {
    expectedType: 'end_user',
    expectedAudience: req.project.id,
  });
  if (
    !claims ||
    typeof claims.sub !== 'string' ||
    claims.sub.length === 0 ||
    typeof claims.role !== 'string' ||
    claims.role.length === 0
  ) {
    req.endUserAuthError = 'Invalid or expired End User token';
    return next();
  }

  req.endUser = {
    sub: claims.sub,
    role: claims.role,
    email: typeof claims.email === 'string' ? claims.email : null,
  };
  return next();
}

/**
 * Mounts Dynamic REST CRUD endpoints under `/rest/*`, routed by `x-api-key`.
 */
export function createDynamicRestRouter({ pool, projectDb, schemaService, config }) {
  const router = express.Router();
  const requireApiKey = createRequireApiKey({ pool });

  router.use(requireApiKey);
  router.use(parseEndUserIfPresent);

  function withTableAction(statusCode, compileFn) {
    return async (req, res, next) => {
      try {
        if (req.apiKey?.type === 'service') {
          assertServiceKeyAuthorized(req.apiKey, req.params.tableName, req.method);
        }
        const schemaGraph = await schemaService.getSchemaForProject(req.project);
        const table = schemaGraph.tables.find((t) => t.name === req.params.tableName);
        if (!table) {
          throw createSchemaError(`Table "public.${req.params.tableName}" does not exist`, 404);
        }
        const rulesMap = await getAccessRulesMapForProject(pool, req.project.id);
        const ownershipPolicy = authorizeTablePolicy({
          table,
          method: req.method,
          rulesMap,
          apiKey: req.apiKey,
          endUser: req.endUser,
          endUserAuthError: req.endUserAuthError,
        });
        const { sql, params } = compileFn(table, req, schemaGraph, {
          ownershipPolicy,
          authorizeEmbed: (targetTable) =>
            authorizeTablePolicy({
              table: targetTable,
              method: 'GET',
              rulesMap,
              apiKey: req.apiKey,
              endUser: req.endUser,
              endUserAuthError: req.endUserAuthError,
            }),
        });
        const result = await projectDb.query(req.project, sql, params);
        return res.status(statusCode).json(result.rows);
      } catch (error) {
        if (error?.status) {
          return res.status(error.status).json({ error: sanitizeRestError(error) });
        }
        return next(error);
      }
    };
  }

  router.get(
    '/:tableName',
    withTableAction(200, (table, req, schemaGraph, authContext) =>
      compileSelectQuery(table, req.query, config, schemaGraph, authContext),
    ),
  );
  router.post(
    '/:tableName',
    withTableAction(201, (table, req, _schemaGraph, { ownershipPolicy }) =>
      compileInsertQuery(table, req.body, ownershipPolicy),
    ),
  );
  router.patch(
    '/:tableName',
    withTableAction(200, (table, req, _schemaGraph, { ownershipPolicy }) =>
      compileUpdateQuery(table, req.body, req.query, ownershipPolicy),
    ),
  );
  router.delete(
    '/:tableName',
    withTableAction(200, (table, req, _schemaGraph, { ownershipPolicy }) =>
      compileDeleteQuery(table, req.query, ownershipPolicy),
    ),
  );

  router.use((_req, res) => {
    res.status(404).json({ error: 'Table or endpoint not found' });
  });

  return router;
}
