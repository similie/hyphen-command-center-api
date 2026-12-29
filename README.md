# 🌐 Hyphen Command Center API

**Hyphen Command Center API** is the backend service of the **Hyphen ecosystem** —  
Similie's open, extensible infrastructure for IoT device management, firmware builds,  
and secure real-time communication through MQTT.

It is built on top of [**Ellipsies**](https://github.com/similie/ellipsies) —  
Similie's TypeScript framework for service orchestration using **TypeORM**, **routing-controllers**,  
and **dependency injection** — enabling fast, modular, production-grade microservices.

---

## 🧭 Overview

The Hyphen Command Center API acts as the **control plane** for connected devices.  
It manages:

- Device registration, telemetry, and command routing
- Secure MQTT communication (AWS IoT Core or alternative brokers)
- Firmware build orchestration through isolated Docker build containers
- Payload forwarding to subscribed services
- Authentication, authorization, and configuration lifecycle

This API is designed to integrate directly with:

- 🖥️ [**Hyphen Command Center (Frontend UI)**](https://github.com/similie/hyphen-command-center) —  
  SvelteKit-based interface for managing devices, builds, and operations
- 🔌 [**Hyphen Connect**](https://github.com/similie/hyphen-connect) —  
  The ESP32-compatible firmware client library that allows embedded systems to connect securely

---

## 🧱 Architecture

                    ┌────────────────────────┐
                    │   Hyphen Command UI    │
                    │ (SvelteKit Frontend)   │
                    └──────────┬─────────────┘
                               │
                  REST / SSE   │
                               ▼
                   ┌──────────────────────────┐
                   │ Hyphen Command Center API│
                   │  (Node.js / Express)     │
                   │                          │
                   │ • Auth / Identity        │
                   │ • Device Registry        │
                   │ • MQTT Integration       │
                   │ • Job Queue (BullMQ)     │
                   │ • Forwarders / Streams   │
                   └──────────┬───────────────┘
                              │
                              ▼
                ┌──────────────────────────────┐
                │ PostgreSQL / TimescaleDB     │
                │ (Ellipsies ORM Schema)       │
                └──────────────────────────────┘
                              │
                              ▼
                ┌──────────────────────────────┐
                │ MQTT Broker (AWS IoT Core)   │
                │   + Leader Election via Redis│
                └──────────────────────────────┘

---

```mermaid
flowchart TD
  CC["Hyphen Command Center (Web UI)"] <--> API["Hyphen Command Center API"]
  API <--> Ellipsies["Ellipsies (Orchestration & Workflow Engine)"]
  API <--> MQTT["MQTT Broker + Certificate Authority"]
  MQTT <--> OS["HyphenOS (Device Runtime)"]
  OS --> Sensors["Sensors / Actuators"]
  CC --> Forwarders["Forwarders / Decoders"]
  Forwarders --> External["External Systems / Data Pipelines"]
```

## ⚡ Features

- **Devices:** register them, read what they send, ask for a value or give them a command. Every command is kept with its outcome: answered, refused or no answer
- **Sites, sensors and highlights:** where devices are, what is connected to which pin, and which values matter to you. You decide what a value means; nothing is tied to one make of device
- **Problems:** a device that is silent, low on battery or losing its signal, from when it starts until it ends. Hyphen looks at the health of devices, not at what they measure
- **Firmware:** builds in a Docker container of their own, for an update over the air or over USB
- **Forwarders:** send what devices measure to other services, for one device, a site or a sensor
- **Visits:** what somebody checked and changed next to a device, from the phone app
- **MQTT:** several copies of the API can run side by side. One of them listens at a time, and another takes over when it stops
- **Access:** one table says which role may use which route (`src/middleware/access.ts`)
- **Modules:** add your own service with a package, see `@similie/hyphen-command-server-types`

---

## 🧰 Prerequisites

- [Node.js 24](https://nodejs.org) and [pnpm](https://pnpm.io)
- [Docker](https://www.docker.com/), for firmware builds
- [PostgreSQL 16+ / TimescaleDB](https://www.timescale.com/)
- [Redis 7+](https://redis.io), the same one Command Center uses
- AWS IoT Core, for the connection to devices and their certificates

## 🚀 Run it

```bash
git clone https://github.com/similie/hyphen-command-center-api.git
cd hyphen-command-center-api
pnpm install
cp env.example .env   # then fill it in
pnpm dev
```

It answers on port 1612. To run it together with Command Center, use the Docker Compose file over there.

| Setting | What it is |
| --- | --- |
| `JWT_CLIENT_SECRET` | Needed, and the same as in Command Center. `openssl rand -hex 32` |
| `ENV_SECRET_KEY` | Protects saved forwarder secrets. Exactly 32 characters: `openssl rand -hex 16` |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE` | A database of its own, not the one of Command Center |
| `REDIS_CONFIG_URL` | The same Redis and the same database number as Command Center |
| `MQTT_IOT_ENDPOINT`, `MQTT_IOT_PORT` | Your AWS IoT endpoint, port 8883 |
| `MQTT_SUBSCRIPTIONS` | The topics to listen to, `Hy/#` for HyphenOS |
| `SYSTEM_IDENTITY_NAME` | The name of this service on MQTT, `CommandCenter` unless you change it |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | An account that may make and remove IoT certificates |
| `AWS_IOT_POLICY_NAME` | Optional. The IoT policy new certificates get |
| `HOST_BUILDS_PATH` | Where firmware builds are kept. In Docker, a folder both the host and the container can reach |
| `COMMAND_ANSWER_SECONDS` | Optional, 60. How long a device has to answer before it counts as "no answer" |
| `ALLOWED_ORIGINS` | Optional. Other web addresses that may use this API, separated by commas. The address in the Command Center settings and the phone apps always may |
| `SERVICE_PORT`, `API_SERVICE_ROUTES` | Optional, `1612` and `/api/v2/` |
| `HYPHEN_MODULES` | Optional. Packages with modules to load, separated by commas |

The settings of the camera module are in `env.example`.

## 🧪 Tests

```bash
node test/run.mjs                        # everything
node test/run.mjs test/access.test.mjs   # one file
```

They need Docker with the images `postgres:16-alpine`, `redis:7-alpine` and `python:3.11-slim`, and start a Postgres and Redis of their own. AWS, MQTT and Docker builds are stand-ins, so nothing reaches a real service or device. They refuse to run in a folder with a `.env`.

## 🗄️ Updating an existing install

The API makes its tables in a new, empty database. It never changes the tables of a database that is in use. When a new version needs that, the API doesn't start and says so.

1. Stop the API and make a backup of its database.
2. Look at what will happen: `npm run migrate -- --show`
3. Do it: `npm run migrate`
4. Start the API.

The update happens as a whole or not at all, and it never removes a table or a column.

**Going back to version 1.2.0 or older:** set `NODE_ENV=production` first. Without it those versions change the tables to fit themselves at every start, which removes the newer columns and what is in them.

**When you change a model,** also add a line to `src/migrations/index.ts`. That list is how an install knows that it needs the update.

## 🧠 Developer Notes

- Firmware builds need the Docker socket of the host.
- When Redis restarts, the API waits for it and goes on. People get "Try again in a moment" meanwhile, and messages of devices are stored once it is back.
- The sensors, highlights and command descriptions a new install starts with are in `src/services/starters.ts`; they are written once and stay deleted when somebody deletes them.
- Every device has its own certificate.
- Some features need HyphenOS on the device. Others only need the topics and messages of Hyphen Connect.

| Project                   | Description                                                                                                                       | Repository                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| **HyphenOS**              | The device runtime environment for ultra-reliable IoT deployments. Includes OTA, telemetry queues, watchdogs, and sensor drivers. | https://github.com/similie/hyphen-os             |
| **HyphenConnect**         | Network + MQTT abstraction layer for ESP32 / Cellular devices. Enables function calls, variable access, and secure OTA.           | https://github.com/similie/hyphen-connect        |
| **Hyphen Command Center** | SvelteKit UI for managing your global device fleet, OTA updates, telemetry, and configuration.                                    | https://github.com/similie/hyphen-command-center |
| **Hyphen Elemental**      | The hardware schematics Similie uses to for our Hyphen Elemental 4 line of Products.                                              | https://github.com/similie/hyphen-elemental      |
| **Ellipsies**             | Workflow + routing engine powering the API: device identity, build pipeline, users, orgs, storage, and message routing.           | https://github.com/similie/ellipsies             |

## 🧑‍💻 Contributing

We welcome community collaboration!

To contribute:

1.  Fork this repository
2.  Create a feature branch
3.  Submit a pull request describing your changes

All contributions are licensed under the same terms as the main project (GPLv3 + Similie commercial terms).

## 🪪 License

This project is licensed under the GPLv3 License with additional commercial-use terms.

Use of this software or any derivatives for commercial or for-profit purposes
requires a commercial license from Similie.
Contact: licensing@similie.org￼

See the full license in LICENSE.md￼

## 🌍 About Similie

Similie builds technology for climate resilience and community empowerment.
We develop IoT platforms, AI tools, and open-source systems to help communities better manage weather, water, and environmental risks.

🌐 https://similie.com

### Hyphen Command Center API

© 2025–2027 Similie￼ — All Rights Reserved
Licensed under GPLv3 with Similie Commercial Use Terms
