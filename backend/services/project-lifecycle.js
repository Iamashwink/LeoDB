import {
  CONNECTION_COLUMNS,
  getProjectForDeveloper,
  listProjectsForDeveloper,
  pickProjectConnectionRecord,
} from './projects.js';

/**
 * Manages Project container lifecycle transitions (idle auto-pause, single-flight wake,
 * manual stop/start/delete, startup label reconciliation, and live health checks).
 */
export function createProjectLifecycleService({
  pool,
  provisioner = null,
  projectDb = null,
  getSchemaService = null,
  config,
}) {
  const projectQueues = new Map();
  const inFlightWakes = new Map();
  let reaperTimer = null;
  let activeReapPromise = null;
  let stopped = false;

  /**
   * Serializes mutating lifecycle operations per Project so incompatible transitions
   * (e.g. wake vs stop/delete/idle-pause) never interleave or coalesce results.
   */
  function runExclusive(projectId, fn) {
    const previous = projectQueues.get(projectId) || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(fn)
      .finally(() => {
        if (projectQueues.get(projectId) === current) {
          projectQueues.delete(projectId);
        }
      });
    projectQueues.set(projectId, current);
    return current;
  }

  async function touchActivity(projectId) {
    await pool.query(
      `UPDATE projects
       SET last_activity_at = NOW()
       WHERE id = $1 AND status = 'RUNNING'`,
      [projectId],
    );
  }

  function createLifecycleError(message, status) {
    const err = new Error(message);
    err.status = status;
    return err;
  }

  async function getOwnedProjectRow(developerId, projectId) {
    const { rows } = await pool.query(
      `SELECT ${CONNECTION_COLUMNS}, p.volume_name, p.error_message, p.last_activity_at
       FROM projects p
       WHERE p.id = $1 AND p.developer_id = $2`,
      [projectId, developerId],
    );
    if (rows.length === 0) {
      throw createLifecycleError('Project not found', 404);
    }
    return rows[0];
  }

  async function startContainerAndWait(project, { verb, errorStatus }) {
    try {
      if (provisioner?.start && project.container_id) {
        await provisioner.start(project.container_id);
      }
      if (provisioner?.waitForReady && project.container_id) {
        await provisioner.waitForReady(project.container_id, {
          dbAdminUser: project.db_admin_user,
          dbName: project.db_name,
        });
      }
    } catch (error) {
      await pool.query(
        `UPDATE projects
         SET status = 'ERROR',
             error_message = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [project.id, error.message],
      );
      throw createLifecycleError(
        `Failed to ${verb} Project Database: ${error.message}`,
        errorStatus,
      );
    }
  }

  /**
   * Wakes a PAUSED Project via a single-flight wake lock, starts its container,
   * waits for PostgreSQL readiness, and resets last_activity_at.
   */
  async function wakeProject(projectId) {
    const existingWake = inFlightWakes.get(projectId);
    if (existingWake) {
      return existingWake;
    }

    const wakePromise = runExclusive(projectId, async () => {
      const { rows } = await pool.query(
        `SELECT ${CONNECTION_COLUMNS}
         FROM projects p
         WHERE p.id = $1`,
        [projectId],
      );
      if (rows.length === 0) {
        throw createLifecycleError('Project not found', 404);
      }

      const project = pickProjectConnectionRecord(rows[0]);
      if (project.status === 'STOPPED') {
        throw createLifecycleError('Project is stopped', 503);
      }
      if (project.status === 'RUNNING') {
        await touchActivity(project.id);
        return project;
      }
      if (project.status !== 'PAUSED') {
        throw createLifecycleError(
          `Project is unavailable (status: ${project.status})`,
          503,
        );
      }

      await startContainerAndWait(project, { verb: 'wake', errorStatus: 503 });

      const { rows: updatedRows } = await pool.query(
        `UPDATE projects p
         SET status = 'RUNNING',
             error_message = NULL,
             last_activity_at = NOW(),
             updated_at = NOW()
         WHERE p.id = $1 AND p.status = 'PAUSED'
         RETURNING ${CONNECTION_COLUMNS}`,
        [project.id],
      );
      if (updatedRows.length === 0) {
        throw createLifecycleError('Project state changed during wake', 503);
      }
      return pickProjectConnectionRecord(updatedRows[0]);
    }).finally(() => {
      if (inFlightWakes.get(projectId) === wakePromise) {
        inFlightWakes.delete(projectId);
      }
    });

    inFlightWakes.set(projectId, wakePromise);
    return wakePromise;
  }

  async function pauseIdleProject(projectId) {
    if (projectQueues.has(projectId)) {
      return;
    }

    await runExclusive(projectId, async () => {
      if (stopped) return;
      const { rows } = await pool.query(
        `SELECT ${CONNECTION_COLUMNS}
         FROM projects p
         WHERE p.id = $1
           AND p.status = 'RUNNING'
           AND p.last_activity_at < NOW() - ($2 * interval '1 millisecond')`,
        [projectId, config.projectIdleTimeoutMs],
      );
      if (rows.length === 0) {
        return;
      }

      const project = pickProjectConnectionRecord(rows[0]);
      if (projectDb) {
        await projectDb.evict(project.id);
      }
      if (provisioner?.stop && project.container_id) {
        await provisioner.stop(project.container_id);
      }

      await pool.query(
        `UPDATE projects
         SET status = 'PAUSED',
             updated_at = NOW()
         WHERE id = $1 AND status = 'RUNNING'`,
        [project.id],
      );
    });
  }

  async function reapIdleProjects() {
    if (stopped) return;
    const { rows } = await pool.query(
      `SELECT id
       FROM projects
       WHERE status = 'RUNNING'
         AND last_activity_at < NOW() - ($1 * interval '1 millisecond')`,
      [config.projectIdleTimeoutMs],
    );

    for (const row of rows) {
      if (stopped) break;
      try {
        await pauseIdleProject(row.id);
      } catch {
        // Keep reaping remaining idle projects if one container stop fails transiently.
      }
    }
  }

  function startReaper() {
    if (reaperTimer || !config.projectIdleReapIntervalMs) {
      return;
    }
    stopped = false;
    reaperTimer = setInterval(() => {
      if (activeReapPromise || stopped) {
        return;
      }
      activeReapPromise = reapIdleProjects().finally(() => {
        activeReapPromise = null;
      });
    }, config.projectIdleReapIntervalMs);
    reaperTimer.unref?.();
  }

  async function stopReaper() {
    stopped = true;
    if (reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
    if (activeReapPromise) {
      await activeReapPromise.catch(() => {});
    }
    await Promise.allSettled(Array.from(projectQueues.values()));
  }

  async function stopProject(developerId, projectId) {
    return runExclusive(projectId, async () => {
      const row = await getOwnedProjectRow(developerId, projectId);
      if (row.status === 'PROVISIONING') {
        throw createLifecycleError('Cannot stop a Project while provisioning', 409);
      }

      if (projectDb) {
        await projectDb.evict(projectId);
      }
      if (provisioner?.stop && row.container_id) {
        await provisioner.stop(row.container_id);
      }

      await pool.query(
        `UPDATE projects
         SET status = 'STOPPED',
             error_message = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId],
      );

      return getProjectForDeveloper(pool, developerId, projectId);
    });
  }

  async function startProject(developerId, projectId) {
    return runExclusive(projectId, async () => {
      const row = await getOwnedProjectRow(developerId, projectId);
      if (row.status === 'PROVISIONING') {
        throw createLifecycleError('Project is currently provisioning', 409);
      }
      if (!row.container_id) {
        throw createLifecycleError('Project has no provisioned container', 409);
      }

      await startContainerAndWait(row, { verb: 'start', errorStatus: 502 });

      await pool.query(
        `UPDATE projects
         SET status = 'RUNNING',
             error_message = NULL,
             last_activity_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [projectId],
      );

      return getProjectForDeveloper(pool, developerId, projectId);
    });
  }

  async function deleteProject(developerId, projectId, { deleteVolume = false } = {}) {
    return runExclusive(projectId, async () => {
      const row = await getOwnedProjectRow(developerId, projectId);
      if (projectDb) {
        await projectDb.evict(projectId);
      }
      const schemaSvc = getSchemaService?.();
      if (schemaSvc?.invalidateSchema) {
        schemaSvc.invalidateSchema(projectId);
      }
      if (provisioner?.remove) {
        await provisioner.remove(row.container_id, {
          removeVolume: Boolean(deleteVolume),
          volumeName: row.volume_name,
          dbName: row.db_name,
        });
      }

      await pool.query(
        'DELETE FROM projects WHERE id = $1 AND developer_id = $2',
        [projectId, developerId],
      );

      return {
        deleted: true,
        id: projectId,
        volumeDeleted: Boolean(deleteVolume),
      };
    });
  }

  async function syncStoppedRunningProject(
    projectId,
    { missing = false, exitCode = 0 } = {},
  ) {
    return runExclusive(projectId, async () => {
      const { rows } = await pool.query(
        'SELECT id, status FROM projects WHERE id = $1',
        [projectId],
      );
      if (rows.length === 0 || rows[0].status !== 'RUNNING') {
        return false;
      }

      if (projectDb) {
        await projectDb.evict(projectId);
      }

      if (missing) {
        await pool.query(
          `UPDATE projects
           SET status = 'ERROR',
               error_message = 'Project Database container is missing',
               updated_at = NOW()
           WHERE id = $1 AND status = 'RUNNING'`,
          [projectId],
        );
      } else if (exitCode !== 0) {
        await pool.query(
          `UPDATE projects
           SET status = 'ERROR',
               error_message = $2,
               updated_at = NOW()
           WHERE id = $1 AND status = 'RUNNING'`,
          [
            projectId,
            `Project Database container exited unexpectedly (exit code ${exitCode})`,
          ],
        );
      } else {
        await pool.query(
          `UPDATE projects
           SET status = 'PAUSED',
               error_message = NULL,
               updated_at = NOW()
           WHERE id = $1 AND status = 'RUNNING'`,
          [projectId],
        );
      }
      return true;
    });
  }

  async function syncRunningProjectsFromDocker(projects) {
    const runningProjects = projects.filter((p) => p.status === 'RUNNING');
    if (runningProjects.length === 0 || !provisioner?.listContainers) {
      return false;
    }

    let containers;
    try {
      containers = await provisioner.listContainers();
    } catch {
      return false;
    }

    const containersByProjectId = new Map();
    for (const container of containers) {
      const projId = container.labels?.['leodb.project_id'];
      if (projId) {
        containersByProjectId.set(projId, container);
      }
    }

    let changed = false;
    for (const project of runningProjects) {
      const container = containersByProjectId.get(project.id);
      if (!container) {
        if (await syncStoppedRunningProject(project.id, { missing: true })) {
          changed = true;
        }
        continue;
      }
      if (container.state !== 'running') {
        const info = await provisioner.inspect?.(container.id).catch(() => null);
        const exitCode = info?.State?.ExitCode ?? 0;
        if (await syncStoppedRunningProject(project.id, { exitCode })) {
          changed = true;
        }
      }
    }
    return changed;
  }

  async function listSyncedProjects(developerId) {
    const projects = await listProjectsForDeveloper(pool, developerId);
    const changed = await syncRunningProjectsFromDocker(projects);
    if (changed) {
      return listProjectsForDeveloper(pool, developerId);
    }
    return projects;
  }

  async function getSyncedProject(developerId, projectId) {
    const project = await getProjectForDeveloper(pool, developerId, projectId);
    if (!project) {
      return null;
    }
    if (project.status === 'RUNNING' && project.containerId && provisioner?.inspect) {
      try {
        const info = await provisioner.inspect(project.containerId);
        if (!info) {
          if (await syncStoppedRunningProject(project.id, { missing: true })) {
            return getProjectForDeveloper(pool, developerId, projectId);
          }
        } else if (!info.State?.Running) {
          const exitCode = info.State?.ExitCode ?? 0;
          if (await syncStoppedRunningProject(project.id, { exitCode })) {
            return getProjectForDeveloper(pool, developerId, projectId);
          }
        }
      } catch {
        // Ignore transient inspect failures and return current DB record.
      }
    }
    return project;
  }

  async function getProjectHealth(developerId, projectId) {
    let row = await getOwnedProjectRow(developerId, projectId);

    let containerHealth = {
      running: false,
      status: row.container_id ? 'unknown' : 'missing',
      healthStatus: null,
    };
    let inspectedInfo = null;
    let errorMessage = row.error_message ?? null;

    if (row.container_id && provisioner?.inspect) {
      try {
        inspectedInfo = await provisioner.inspect(row.container_id);
        if (!inspectedInfo) {
          containerHealth = { running: false, status: 'missing', healthStatus: null };
        } else {
          containerHealth = {
            running: Boolean(inspectedInfo.State?.Running),
            status: inspectedInfo.State?.Status || 'unknown',
            healthStatus: inspectedInfo.State?.Health?.Status || null,
          };
        }
      } catch (err) {
        containerHealth = { running: false, status: 'unreachable', healthStatus: null };
        errorMessage = errorMessage || err.message;
      }
    } else if (row.container_id && provisioner?.health) {
      try {
        containerHealth = await provisioner.health(row.container_id);
      } catch (err) {
        containerHealth = { running: false, status: 'unreachable', healthStatus: null };
        errorMessage = errorMessage || err.message;
      }
    }

    if (
      row.status === 'RUNNING' &&
      !containerHealth.running &&
      containerHealth.status !== 'unreachable'
    ) {
      const isMissing = containerHealth.status === 'missing';
      const exitCode = inspectedInfo?.State?.ExitCode ?? 0;
      const synced = await syncStoppedRunningProject(row.id, {
        missing: isMissing,
        exitCode,
      });
      if (synced) {
        row = await getOwnedProjectRow(developerId, projectId);
        errorMessage = row.error_message ?? null;
      }
    }

    const projectRecord = pickProjectConnectionRecord(row);
    let databaseReachable = false;
    let latencyMs = null;

    if (containerHealth.running && projectDb) {
      const startedAt = Date.now();
      try {
        await projectDb.query(projectRecord, 'SELECT 1');
        databaseReachable = true;
        latencyMs = Date.now() - startedAt;
      } catch (err) {
        databaseReachable = false;
        latencyMs = Date.now() - startedAt;
        errorMessage = errorMessage || err.message;
      }
    } else if (row.status === 'RUNNING' && !containerHealth.running && !errorMessage) {
      errorMessage = `Project Database container is not running (status: ${containerHealth.status})`;
    }

    const project = await getProjectForDeveloper(pool, developerId, projectId);

    return {
      health: {
        projectId: row.id,
        projectStatus: row.status,
        containerId: row.container_id ?? null,
        containerName: row.container_name,
        containerStatus: containerHealth.status,
        running: Boolean(containerHealth.running),
        healthStatus: containerHealth.healthStatus ?? null,
        databaseReachable,
        latencyMs,
        lastActivityAt: row.last_activity_at,
        checkedAt: new Date().toISOString(),
        error: errorMessage,
      },
      project,
    };
  }

  /**
   * Reconciles Project Database container states via `leodb.project_id` labels
   * against the Control Plane Database on platform startup.
   */
  async function reconcileOnStartup() {
    const { rows: projects } = await pool.query(
      'SELECT id, status, container_id, error_message FROM projects',
    );
    if (projects.length === 0 || !provisioner?.listContainers) {
      return { reconciled: 0 };
    }

    if (provisioner.ensureNetwork) {
      await provisioner.ensureNetwork().catch(() => {});
    }

    let containers;
    try {
      containers = await provisioner.listContainers();
    } catch {
      return { reconciled: 0 };
    }

    const containersByProjectId = new Map();
    for (const container of containers) {
      const projId = container.labels?.['leodb.project_id'];
      if (projId) {
        containersByProjectId.set(projId, container);
      }
    }

    let reconciled = 0;

    for (const project of projects) {
      const container = containersByProjectId.get(project.id);
      if (!container) {
        if (project.status === 'RUNNING') {
          if (await syncStoppedRunningProject(project.id, { missing: true })) {
            reconciled += 1;
          }
        } else if (project.status !== 'ERROR') {
          await pool.query(
            `UPDATE projects
             SET status = 'ERROR',
                 error_message = 'Project Database container is missing',
                 updated_at = NOW()
             WHERE id = $1`,
            [project.id],
          );
          reconciled += 1;
        }
        continue;
      }

      if (project.container_id !== container.id) {
        await pool.query(
          `UPDATE projects
           SET container_id = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [project.id, container.id],
        );
      }

      const isRunning = container.state === 'running';

      if (isRunning) {
        if (
          project.status === 'STOPPED' ||
          project.status === 'PAUSED' ||
          project.status === 'ERROR'
        ) {
          if (provisioner.stop) {
            await provisioner.stop(container.id).catch(() => {});
          }
          reconciled += 1;
        } else if (project.status === 'PROVISIONING') {
          if (provisioner.stop) {
            await provisioner.stop(container.id).catch(() => {});
          }
          await pool.query(
            `UPDATE projects
             SET status = 'ERROR',
                 error_message = 'Project provisioning was interrupted before completion',
                 updated_at = NOW()
             WHERE id = $1`,
            [project.id],
          );
          reconciled += 1;
        }
      } else if (project.status === 'RUNNING') {
        const info = await provisioner.inspect?.(container.id).catch(() => null);
        const exitCode = info?.State?.ExitCode ?? 0;
        if (await syncStoppedRunningProject(project.id, { exitCode })) {
          reconciled += 1;
        }
      } else if (project.status === 'PROVISIONING') {
        await pool.query(
          `UPDATE projects
           SET status = 'ERROR',
               error_message = 'Project provisioning was interrupted before completion',
               updated_at = NOW()
           WHERE id = $1`,
          [project.id],
        );
        reconciled += 1;
      }
    }

    return { reconciled };
  }

  return {
    wakeProject,
    touchActivity,
    stopProject,
    startProject,
    deleteProject,
    listSyncedProjects,
    getSyncedProject,
    getProjectHealth,
    reconcileOnStartup,
    reapIdleProjects,
    startReaper,
    stopReaper,
  };
}
