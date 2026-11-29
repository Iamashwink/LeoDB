# LeoDB

LeoDB is a self-hostable Backend-as-a-Service (BaaS) platform built with Node.js, React, Tailwind CSS, and PostgreSQL. Each **Project** provisions an isolated PostgreSQL **Project Database** container and persistent volume on an internal Docker bridge network, managed from a single control plane.

## Self-Hosting with Docker Compose

### Prerequisites

- Docker Engine with Docker Compose (`docker compose`)
- Access to `/var/run/docker.sock` on the host

### Quick Start

1. Optional: copy `.env.example` to `.env` and customize credentials (`CONTROL_PLANE_PASSWORD`), port (`LEODB_PORT`), or lifecycle timeouts:

   ```bash
   cp .env.example .env
   ```

2. Build and start LeoDB and its **Control Plane Database**:

   ```bash
   docker compose up -d --build
   ```

3. Open the LeoDB portal at `http://localhost:3000` (or check health at `GET /health`).

### Architecture & Network Isolation

- **`control-plane-db` (`postgres:16-alpine`)**: Stores LeoDB platform metadata (**Developers**, **Projects**, **Public Keys**, hashed **Service Keys**, and access rules) in the persistent `leodb_control_plane_data` volume. No host PostgreSQL port is published by default.
- **`leodb` (Node.js + Vite portal bundle)**: Serves the management portal (`/`), control-plane APIs (`/portal/*`), End User auth (`/auth/*`), and Dynamic REST engine (`/rest/*`). Mounts `/var/run/docker.sock` to provision and reconcile **Project Database** containers.
- **Internal Project Network (`DOCKER_NETWORK_NAME`, default `leodb-internal`)**: Created as a Docker `bridge` network with `Internal: true`. Each **Project Database** container attaches only to this internal network with no public host ports bound by default, and the `leodb` container attaches automatically so it can reach **Project Databases** directly.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LEODB_BIND_HOST` | `0.0.0.0` | Host interface bound by Docker Compose for the LeoDB HTTP server |
| `LEODB_PORT` | `3000` | Host port mapped to LeoDB |
| `CONTROL_PLANE_DB` | `leodb_control_plane` | PostgreSQL database name for `control-plane-db` |
| `CONTROL_PLANE_USER` | `leodb` | PostgreSQL user for `control-plane-db` |
| `CONTROL_PLANE_PASSWORD` | `leodb` | PostgreSQL password for `control-plane-db` |
| `CONTROL_PLANE_POSTGRES_IMAGE` | `postgres:16-alpine` | Image used for `control-plane-db` |
| `DATABASE_URL` | *(required locally)* | PostgreSQL connection URL when running outside Compose |
| `HOST` / `PORT` | `0.0.0.0` / `3000` | Server bind host and container listen port |
| `SESSION_TTL_HOURS` | `168` | Developer portal session TTL in hours |
| `COOKIE_SECURE` | `false` | Set `true` when serving behind HTTPS |
| `DOCKER_SOCKET_PATH` | `/var/run/docker.sock` | Host Docker Engine socket path |
| `DOCKER_NETWORK_NAME` | `leodb-internal` | Internal bridge network name for **Project Databases** |
| `POSTGRES_IMAGE` | `postgres:16-alpine` | Image used for spawned **Project Databases** |
| `REST_DEFAULT_LIMIT` | `100` | Default row limit for `/rest/*` queries |
| `REST_MAX_LIMIT` | `1000` | Maximum row limit for `/rest/*` queries |
| `REST_EMBED_LIMIT` | *(unset)* | Optional cap for embedded 1:M child rows |
| `REST_MAX_JOIN_DEPTH` | `3` | Maximum nested FK embed depth |
| `END_USER_JWT_TTL_SECONDS` | `900` | End User access JWT TTL in seconds |
| `END_USER_REFRESH_TTL_HOURS` | `720` | End User refresh token TTL in hours |
| `PROJECT_IDLE_TIMEOUT_MS` | `900000` | Inactivity duration before a `RUNNING` Project auto-pauses |
| `PROJECT_IDLE_REAP_INTERVAL_MS` | `60000` | Background idle reaper interval (`0` disables) |

## Local Development & Tests

```bash
npm install
npm run build
npm test
```

Run the real Docker Engine & Docker Compose smoke suites directly:

```bash
npm run test:smoke
```
