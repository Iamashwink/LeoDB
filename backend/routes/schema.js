import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';

const uuidSchema = z.string().uuid();

const referenceSchema = z.object({
  schema: z.string().trim().min(1).optional(),
  table: z.string().trim().min(1),
  column: z.string().trim().min(1),
  onDelete: z.string().trim().optional(),
  onUpdate: z.string().trim().optional(),
});

const columnSchema = z.object({
  name: z.string().trim().min(1),
  type: z.string().trim().min(1),
  nullable: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  primaryKey: z.boolean().optional(),
  unique: z.boolean().optional(),
  references: referenceSchema.optional(),
});

const foreignKeySchema = z.object({
  name: z.string().trim().min(1).optional(),
  columns: z.array(z.string().trim().min(1)).min(1),
  referencedSchema: z.string().trim().min(1).optional(),
  referencedTable: z.string().trim().min(1),
  referencedColumns: z.array(z.string().trim().min(1)).min(1),
  onDelete: z.string().trim().optional(),
  onUpdate: z.string().trim().optional(),
});

const uniqueConstraintSchema = z.object({
  name: z.string().trim().min(1).optional(),
  columns: z.array(z.string().trim().min(1)).min(1),
});

const createTableBodySchema = z.object({
  schema: z.string().trim().optional(),
  name: z.string().trim().min(1),
  columns: z.array(columnSchema).min(1),
  primaryKey: z.array(z.string().trim().min(1)).optional(),
  uniqueConstraints: z.array(uniqueConstraintSchema).optional(),
  foreignKeys: z.array(foreignKeySchema).optional(),
});

const alterColumnSchema = z.object({
  name: z.string().trim().min(1),
  newName: z.string().trim().min(1).optional(),
  type: z.string().trim().min(1).optional(),
  nullable: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});

const alterTableBodySchema = z.object({
  schema: z.string().trim().optional(),
  newName: z.string().trim().min(1).optional(),
  addColumns: z.array(columnSchema).optional(),
  alterColumns: z.array(alterColumnSchema).optional(),
  dropColumns: z.array(z.string().trim().min(1)).optional(),
  addPrimaryKey: z.array(z.string().trim().min(1)).optional(),
  dropPrimaryKey: z.string().trim().min(1).optional(),
  addForeignKeys: z.array(foreignKeySchema).optional(),
  dropForeignKeys: z.array(z.string().trim().min(1)).optional(),
  addUniqueConstraints: z.array(uniqueConstraintSchema).optional(),
  dropUniqueConstraints: z.array(z.string().trim().min(1)).optional(),
});

/**
 * Mounts Visual Schema Builder and Introspection routes under `/portal/projects/:projectId/schema`.
 */
export function createProjectSchemaRouter({ pool, schemaService }) {
  const router = express.Router({ mergeParams: true });
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  function parseProjectId(req, res) {
    const parsed = uuidSchema.safeParse(req.params.projectId);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid project ID' });
      return null;
    }
    return parsed.data;
  }

  function handleRouteError(error, res, next) {
    if (error?.status) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }

  router.get('/', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    if (req.query.schema && req.query.schema !== 'public') {
      return res.status(403).json({
        error: `Schema "${req.query.schema}" is protected; only "public" is exposed`,
      });
    }

    try {
      const schema = await schemaService.getSchema({
        developerId: req.developer.id,
        projectId,
        refresh: req.query.refresh === 'true',
      });
      return res.status(200).json({ schema });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.get('/tables/:tableName/rows', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    const targetSchema =
      typeof req.query.schema === 'string' ? req.query.schema : undefined;

    try {
      const result = await schemaService.getTableRows({
        developerId: req.developer.id,
        projectId,
        tableName: req.params.tableName,
        schema: targetSchema,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/tables', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    const parsed = createTableBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid table definition',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await schemaService.createTable({
        developerId: req.developer.id,
        projectId,
        input: parsed.data,
      });
      return res.status(201).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.patch('/tables/:tableName', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    const querySchema = typeof req.query.schema === 'string' ? req.query.schema : undefined;
    const parsed = alterTableBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid table alteration input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await schemaService.alterTable({
        developerId: req.developer.id,
        projectId,
        tableName: req.params.tableName,
        patch: {
          ...parsed.data,
          schema: parsed.data.schema ?? querySchema,
        },
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.delete('/tables/:tableName', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    const targetSchema =
      typeof req.query.schema === 'string'
        ? req.query.schema
        : req.body?.schema;
    const cascade = req.query.cascade === 'true' || req.body?.cascade === true;

    try {
      const result = await schemaService.dropTable({
        developerId: req.developer.id,
        projectId,
        tableName: req.params.tableName,
        schema: targetSchema,
        cascade,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  return router;
}
