import http from 'node:http';
import os from 'node:os';
import { Duplex } from 'node:stream';

/**
 * Decodes Docker Engine's multiplexed non-TTY exec stream (`[type,0,0,0,size_be32][payload]`).
 */
function decodeDockerStream(buffer) {
  const stdoutChunks = [];
  const stderrChunks = [];
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    const frameSize = buffer.readUInt32BE(offset + 4);
    const frameStart = offset + 8;
    const frameEnd = frameStart + frameSize;

    if (frameEnd > buffer.length || (streamType !== 1 && streamType !== 2 && streamType !== 0)) {
      stdoutChunks.push(buffer.subarray(offset));
      break;
    }

    const payload = buffer.subarray(frameStart, frameEnd);
    if (streamType === 2) {
      stderrChunks.push(payload);
    } else {
      stdoutChunks.push(payload);
    }
    offset = frameEnd;
  }

  return {
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates a Docker Engine provisioner communicating over the local Docker Unix socket.
 */
export function createDockerProvisioner({
  socketPath = '/var/run/docker.sock',
  networkName = 'leodb-internal',
  postgresImage = 'postgres:16-alpine',
  readinessTimeoutMs = 30000,
} = {}) {
  function request(method, path, body = undefined, { acceptStatuses = [], rawResponse = false } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const headers = {};
      if (payload !== null) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(payload);
      }

      const req = http.request(
        {
          socketPath,
          path,
          method,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const rawBuffer = Buffer.concat(chunks);
            const status = res.statusCode || 500;
            const isOk = (status >= 200 && status < 300) || acceptStatuses.includes(status);

            if (rawResponse) {
              if (!isOk) {
                return reject(new Error(`Docker API ${method} ${path} failed (${status}): ${rawBuffer.toString('utf8')}`));
              }
              return resolve({ status, headers: res.headers, rawBuffer });
            }

            const text = rawBuffer.toString('utf8');
            let json = null;
            if (text) {
              try {
                json = JSON.parse(text);
              } catch {
                json = null;
              }
            }

            if (!isOk) {
              const message = json?.message || text || `HTTP ${status}`;
              return reject(new Error(`Docker API ${method} ${path} failed (${status}): ${message}`));
            }

            return resolve({ status, headers: res.headers, json, text });
          });
        },
      );

      req.on('error', (error) => {
        reject(new Error(`Docker socket error (${socketPath}): ${error.message}`));
      });

      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }

  let cachedSelfContainerId;

  async function resolveSelfContainerId() {
    if (cachedSelfContainerId !== undefined) {
      return cachedSelfContainerId;
    }
    try {
      const info = await inspect(os.hostname());
      cachedSelfContainerId = info?.Id || null;
    } catch {
      cachedSelfContainerId = null;
    }
    return cachedSelfContainerId;
  }

  async function ensureSelfConnectedToNetwork(targetNetwork = networkName) {
    const selfId = await resolveSelfContainerId();
    if (!selfId) {
      return;
    }
    const selfInfo = await inspect(selfId);
    if (selfInfo?.NetworkSettings?.Networks?.[targetNetwork]) {
      return;
    }
    await request(
      'POST',
      `/networks/${encodeURIComponent(targetNetwork)}/connect`,
      { Container: selfId },
      { acceptStatuses: [409] },
    ).catch(() => {});
  }

  async function ensureNetwork(targetNetwork = networkName) {
    const existing = await request(
      'GET',
      `/networks/${encodeURIComponent(targetNetwork)}`,
      undefined,
      { acceptStatuses: [404] },
    );
    if (existing.status !== 200) {
      await request(
        'POST',
        '/networks/create',
        {
          Name: targetNetwork,
          Driver: 'bridge',
          Internal: true,
          CheckDuplicate: true,
          Labels: { 'leodb.managed': 'true' },
        },
        { acceptStatuses: [409] },
      );
    }

    await ensureSelfConnectedToNetwork(targetNetwork);
  }

  async function inspectResource(resourcePath) {
    const res = await request('GET', resourcePath, undefined, {
      acceptStatuses: [404],
    });
    return res.status === 404 ? null : res.json;
  }

  async function inspectNetwork(targetNetwork = networkName) {
    return inspectResource(`/networks/${encodeURIComponent(targetNetwork)}`);
  }

  async function inspectVolume(volumeName) {
    return inspectResource(`/volumes/${encodeURIComponent(volumeName)}`);
  }

  async function ensureImage(image = postgresImage) {
    const existing = await request(
      'GET',
      `/images/${encodeURIComponent(image)}/json`,
      undefined,
      { acceptStatuses: [404] },
    );
    if (existing.status === 200) {
      return;
    }

    const res = await request(
      'POST',
      `/images/create?fromImage=${encodeURIComponent(image)}`,
      undefined,
      { rawResponse: true },
    );

    const lines = res.rawBuffer.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const errMsg = event?.errorDetail?.message || event?.error;
      if (errMsg) {
        throw new Error(`Docker image pull failed for ${image}: ${errMsg}`);
      }
    }
  }

  async function inspect(containerId) {
    return inspectResource(`/containers/${encodeURIComponent(containerId)}/json`);
  }

  async function exec(containerId, cmd) {
    const created = await request(
      'POST',
      `/containers/${encodeURIComponent(containerId)}/exec`,
      {
        AttachStdout: true,
        AttachStderr: true,
        Cmd: cmd,
      },
    );

    const execId = created.json.Id;
    const started = await request(
      'POST',
      `/exec/${encodeURIComponent(execId)}/start`,
      { Detach: false, Tty: false },
      { rawResponse: true },
    );

    const inspected = await request('GET', `/exec/${encodeURIComponent(execId)}/json`);
    const { stdout, stderr } = decodeDockerStream(started.rawBuffer);

    return {
      exitCode: inspected.json?.ExitCode ?? 1,
      stdout,
      stderr,
    };
  }

  function openTcpStream(containerId, targetHost = '127.0.0.1', targetPort = 5432) {
    let rawSocket = null;
    let destroyed = false;
    let connected = false;
    let noDelay = false;
    let keepAlive = null;
    let refState = true;
    const pendingWrites = [];

    const stream = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        if (destroyed) {
          return callback(new Error('Stream destroyed'));
        }
        if (!rawSocket) {
          pendingWrites.push({ chunk, encoding, callback });
          return undefined;
        }
        return rawSocket.write(chunk, encoding, callback);
      },
      final(callback) {
        if (rawSocket && !rawSocket.destroyed) {
          rawSocket.end(callback);
        } else {
          callback();
        }
      },
      destroy(err, callback) {
        destroyed = true;
        while (pendingWrites.length > 0) {
          const item = pendingWrites.shift();
          item.callback(err || new Error('Stream destroyed'));
        }
        if (rawSocket && !rawSocket.destroyed) {
          rawSocket.destroy();
        }
        callback(err);
      },
    });

    stream.setNoDelay = (enable = true) => {
      noDelay = Boolean(enable);
      if (rawSocket?.setNoDelay) {
        rawSocket.setNoDelay(noDelay);
      }
      return stream;
    };

    stream.setKeepAlive = (enable = false, initialDelay = 0) => {
      keepAlive = { enable: Boolean(enable), initialDelay };
      if (rawSocket?.setKeepAlive) {
        rawSocket.setKeepAlive(keepAlive.enable, keepAlive.initialDelay);
      }
      return stream;
    };

    stream.ref = () => {
      refState = true;
      rawSocket?.ref?.();
      return stream;
    };

    stream.unref = () => {
      refState = false;
      rawSocket?.unref?.();
      return stream;
    };

    stream.connect = () => {
      request(
        'POST',
        `/containers/${encodeURIComponent(containerId)}/exec`,
        {
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Cmd: ['nc', '-n', String(targetHost), String(targetPort)],
        },
      )
        .then((created) => {
          if (destroyed) return;
          const execId = created.json.Id;
          const startBody = JSON.stringify({ Detach: false, Tty: false });
          const req = http.request({
            socketPath,
            path: `/exec/${encodeURIComponent(execId)}/start`,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(startBody),
              connection: 'Upgrade',
              upgrade: 'tcp',
            },
          });

          let frameBuffer = Buffer.alloc(0);
          let stderrText = '';

          function handleDockerChunk(chunk) {
            if (!chunk || chunk.length === 0) return;
            frameBuffer = Buffer.concat([frameBuffer, chunk]);
            while (frameBuffer.length >= 8) {
              const streamType = frameBuffer[0];
              const frameSize = frameBuffer.readUInt32BE(4);
              if (streamType !== 0 && streamType !== 1 && streamType !== 2) {
                stream.push(frameBuffer);
                frameBuffer = Buffer.alloc(0);
                break;
              }
              if (frameBuffer.length < 8 + frameSize) {
                break;
              }
              const payload = frameBuffer.subarray(8, 8 + frameSize);
              frameBuffer = frameBuffer.subarray(8 + frameSize);
              if (streamType === 2) {
                stderrText += payload.toString('utf8');
              } else if (payload.length > 0) {
                stream.push(payload);
              }
            }
          }

          req.on('upgrade', (_res, socket, head) => {
            if (destroyed) {
              socket.destroy();
              return;
            }
            rawSocket = socket;
            if (noDelay) socket.setNoDelay?.(true);
            if (keepAlive) socket.setKeepAlive?.(keepAlive.enable, keepAlive.initialDelay);
            if (!refState) socket.unref?.();

            socket.on('data', handleDockerChunk);
            socket.on('end', () => {
              if (stderrText && !connected) {
                const err = new Error(stderrText.trim());
                err.code = 'ECONNREFUSED';
                stream.destroy(err);
                return;
              }
              stream.push(null);
            });
            socket.on('error', (err) => {
              if (!destroyed) {
                stream.destroy(err);
              }
            });
            socket.on('close', () => {
              if (!destroyed) {
                stream.destroy();
              }
            });

            if (head && head.length > 0) {
              handleDockerChunk(head);
            }

            connected = true;
            while (pendingWrites.length > 0) {
              const item = pendingWrites.shift();
              socket.write(item.chunk, item.encoding, item.callback);
            }
            stream.emit('connect');
          });

          req.on('response', (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const msg = Buffer.concat(chunks).toString('utf8');
              const err = new Error(
                `Docker exec stream failed (${res.statusCode}): ${msg}`,
              );
              err.code = 'ECONNREFUSED';
              stream.destroy(err);
            });
          });

          req.on('error', (err) => {
            if (!destroyed) {
              stream.destroy(err);
            }
          });

          req.write(startBody);
          req.end();
        })
        .catch((err) => {
          if (!destroyed) {
            stream.destroy(err);
          }
        });

      return stream;
    };

    return stream;
  }

  async function waitForPostgresReady(containerId, { dbAdminUser, dbName }) {
    const deadline = Date.now() + readinessTimeoutMs;
    while (Date.now() < deadline) {
      const info = await inspect(containerId);
      if (!info || !info.State?.Running) {
        const exitCode = info?.State?.ExitCode;
        throw new Error(`Project Database container exited unexpectedly (exitCode=${exitCode ?? 'unknown'})`);
      }

      try {
        const check = await exec(containerId, [
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-p',
          '5432',
          '-U',
          dbAdminUser,
          '-d',
          dbName,
        ]);
        if (check.exitCode === 0) {
          return;
        }
      } catch {
        // Container exec may fail transiently right after start; retry until timeout.
      }

      await delay(250);
    }

    throw new Error(`Timed out waiting for PostgreSQL readiness in container ${containerId}`);
  }

  async function start(containerId) {
    await request(
      'POST',
      `/containers/${encodeURIComponent(containerId)}/start`,
      undefined,
      { acceptStatuses: [304] },
    );
  }

  async function stop(containerId) {
    await request(
      'POST',
      `/containers/${encodeURIComponent(containerId)}/stop`,
      undefined,
      { acceptStatuses: [304, 404] },
    );
  }

  async function remove(containerId, { removeVolume = false, volumeName } = {}) {
    if (containerId) {
      await request(
        'DELETE',
        `/containers/${encodeURIComponent(containerId)}?force=true`,
        undefined,
        { acceptStatuses: [404] },
      );
    }
    if (removeVolume && volumeName) {
      await request(
        'DELETE',
        `/volumes/${encodeURIComponent(volumeName)}?force=true`,
        undefined,
        { acceptStatuses: [404] },
      );
    }
    return { removed: true, containerId };
  }

  async function removeNetwork(targetNetwork = networkName) {
    await request(
      'DELETE',
      `/networks/${encodeURIComponent(targetNetwork)}`,
      undefined,
      { acceptStatuses: [404] },
    );
  }

  async function health(containerId) {
    const info = await inspect(containerId);
    if (!info) {
      return { running: false, status: 'missing', healthStatus: null };
    }
    return {
      running: Boolean(info.State?.Running),
      status: info.State?.Status || 'unknown',
      healthStatus: info.State?.Health?.Status || null,
    };
  }

  async function listContainers() {
    const filters = encodeURIComponent(
      JSON.stringify({ label: ['leodb.project_id'] }),
    );
    const res = await request('GET', `/containers/json?all=true&filters=${filters}`);
    const list = Array.isArray(res.json) ? res.json : [];
    return list.map((container) => ({
      id: container.Id,
      names: Array.isArray(container.Names) ? container.Names : [],
      state: container.State || 'unknown',
      status: container.Status || '',
      labels: container.Labels || {},
    }));
  }

  async function run({
    projectId,
    containerName,
    volumeName,
    networkName: targetNetwork = networkName,
    dbName,
    dbAdminUser,
    dbAdminPassword,
  }) {
    let createdVolume = false;
    let createdContainerId = null;

    try {
      await ensureNetwork(targetNetwork);
      await ensureImage(postgresImage);

      await request('POST', '/volumes/create', {
        Name: volumeName,
        Labels: {
          'leodb.managed': 'true',
          'leodb.project_id': projectId,
        },
      });
      createdVolume = true;

      const created = await request(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        {
          Image: postgresImage,
          Env: [
            `POSTGRES_USER=${dbAdminUser}`,
            `POSTGRES_PASSWORD=${dbAdminPassword}`,
            `POSTGRES_DB=${dbName}`,
          ],
          Labels: {
            'leodb.managed': 'true',
            'leodb.project_id': projectId,
          },
          HostConfig: {
            Binds: [`${volumeName}:/var/lib/postgresql/data`],
            NetworkMode: targetNetwork,
            PortBindings: {},
            RestartPolicy: { Name: 'unless-stopped' },
          },
        },
      );
      createdContainerId = created.json.Id;

      await start(createdContainerId);
      await waitForPostgresReady(createdContainerId, { dbAdminUser, dbName });

      return {
        containerId: createdContainerId,
        containerName,
        volumeName,
        networkName: targetNetwork,
        dbHost: containerName,
        dbPort: 5432,
        dbName,
        dbAdminUser,
        dbAdminPassword,
        status: 'running',
      };
    } catch (error) {
      await remove(createdContainerId, {
        removeVolume: createdVolume,
        volumeName,
      }).catch(() => {});
      throw error;
    }
  }

  return {
    run,
    start,
    stop,
    remove,
    removeNetwork,
    ensureNetwork,
    inspect,
    inspectNetwork,
    inspectVolume,
    health,
    listContainers,
    waitForReady: waitForPostgresReady,
    exec,
    openTcpStream,
  };
}
