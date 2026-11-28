import express from 'express';
import { createRequireApiKey } from '../middleware/require-api-key.js';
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

/**
 * Mounts Dynamic REST CRUD endpoints under `/rest/*`, routed by `x-api-key`.
 */
export function createDynamicRestRouter({ pool, projectDb, schemaService, config }) {
  const router = express.Router();
  const requireApiKey = createRequireApiKey({ pool });

  router.use(requireApiKey);

  function withTableAction(statusCode, compileFn) {
    return async (req, res, next) => {
      try {
        const schemaGraph = await schemaService.getSchemaForProject(req.project);
        const table = schemaGraph.tables.find((t) => t.name === req.params.tableName);
        if (!table) {
          throw createSchemaError(`Table "public.${req.params.tableName}" does not exist`, 404);
        }
        const { sql, params } = compileFn(table, req, schemaGraph);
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
    withTableAction(200, (table, req, schemaGraph) =>
      compileSelectQuery(table, req.query, config, schemaGraph),
    ),
  );
  router.post(
    '/:tableName',
    withTableAction(201, (table, req) => compileInsertQuery(table, req.body)),
  );
  router.patch(
    '/:tableName',
    withTableAction(200, (table, req) => compileUpdateQuery(table, req.body, req.query)),
  );
  router.delete(
    '/:tableName',
    withTableAction(200, (table, req) => compileDeleteQuery(table, req.query)),
  );

  router.use((_req, res) => {
    res.status(404).json({ error: 'Table or endpoint not found' });
  });

  return router;
}
