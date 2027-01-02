# Hyphen Command Center API

The part of Hyphen that talks to devices. It takes in what they send, passes commands on, builds
their firmware and hands measurements to your own systems. Hyphen is an open platform by
[Similie](https://similie.com) for fleets of devices that measure things: weather stations, water
levels, or whatever you connect.

People use it through [Hyphen Command Center](https://github.com/similie/hyphen-command-center), the
web app. To run the two together, start with the Docker Compose file over there.

## What it does

- **Devices:** registers them, gives each its own certificate, and keeps what they send
- **Commands:** asks a device for a value or gives it an order, and keeps the outcome: answered, refused or no answer
- **Sites, sensors and highlights:** where devices are, what is connected to which pin, and which values matter. You decide what a value means; nothing is tied to one make of device
- **History:** what a device measured over a day, a week, a month or a year. Every message stays, and the readings of each hour are counted beside it, so a year of one reading a minute is there at once
- **Problems:** a device that is silent, low on battery or losing its signal, from when it starts until it ends. Hyphen looks at the health of devices, not at what they measure
- **Firmware:** builds it from your repository in a container of its own, for an update over the air or over USB.
  A device can have settings of its own, such as the WiFi of its site
- **Forwarders:** send measurements on over HTTP or MQTT, for the whole fleet, a site, a sensor or one device
- **Flows:** the next step after forwarders. A message goes through steps that rename, decode, compare, wait or ask, and on to one or more places. People draw them in Command Center. See [Flows](#flows)
- **Agents:** assistants such as Claude look at the fleet, over the [Model Context Protocol](https://modelcontextprotocol.io). They find devices, values, payloads and orders. Once an admin allows it, they also read variables from devices and run functions
- **Apps:** programs of your own read the fleet with a key, through the [SDK](https://github.com/similie/command-center-sdk) or plain HTTP
- **Visits:** what somebody checked and changed next to a device, from the phone app

## How it fits together

```mermaid
flowchart TD
  CC["Command Center"] <--> API["Command Center API (this repository)"]
  API <--> MQTT["AWS IoT Core"]
  MQTT <--> Devices["Devices"]
  API --> Build["Firmware builder, in Docker"]
  API --> Others["Your own systems, through forwarders and flows"]
  Agents["Agents, such as Claude"] --> CC
  Apps["Your own programs, through the SDK"] --> CC
  API --- DB[("PostgreSQL and Redis")]
```

It is written in TypeScript on [Ellipsies](https://github.com/similie/ellipsies), our framework
around TypeORM and routing-controllers. Several copies can run side by side: one of them listens to
the devices at a time, and another takes over when it stops.

### What a device sends

Any device that speaks MQTT can take part. [HyphenOS](https://github.com/similie/hyphen-os) and
[Hyphen Connect](https://github.com/similie/hyphen-connect) do all of this for you. Messages are JSON
and name the device in `device`, `id` or the topic. They may also be MessagePack, which is about a
fifth smaller: the API notices it by the first byte and keeps such a message as JSON. Numbers of up
to six digits stay exactly as they were.

| Topic | What it is for |
| --- | --- |
| `Hy/Post/Register/{identity}` | A device says which functions and variables it has |
| `Hy/Post/Heartbeat/{identity}` | Its health: battery, signal, how long it has been running. After its function `getPosition` also where it is, in `sys.gps`: that becomes its place on the map with its elevation, once for each time it looked. An elevation from fewer than 16 satellites can be far off, so it waits as `rough` in `meta.position` until somebody accepts it. One that somebody typed in stays |
| `Hy/Post/{anything}/{identity}` | Measurements |
| `Hy/Post/Function/{identity}/{name}/{request}` | An order to a device |
| `Hy/Post/Function/Result/{identity}/{name}/{request}` | Its answer. The same with `Variable` to ask for a value |
| `Hy/Config/…` | The time, sensors and firmware updates |

`Hy` is the start `MQTT_SUBSCRIPTIONS` names.

### Looking back

`GET /devices/history?device=…&reading=…&range=month&on=2026-12-01` gives one reading over a `day`, `week`, `month` or
`year`. Without `on` it is the latest: the last 24 hours, 7 days, 30 days or 12 months. `reading` is the id of a highlight, the key of
a sensor or `*`, and the name of the value, with a space between them.

Days start at midnight where the device is: in the time zone of its site, or else in the one the device was set to. That
also holds for zones with half an hour or a quarter, and for days on which the clock changes. A reading counts when
it was measured. Hours are kept as they were sent, so a highlight with another scale or unit needs no new count.

### Public pages

A device can have a page for people without an account. It is closed until an admin opens it.

| Request | What it does | Who |
|---|---|---|
| `GET /publicpages/device/:device` | How the page is set up | Managers |
| `PUT /publicpages/device/:device` | Saves `open`, `title`, `about` and `readings`, a list of `{ id, name }` in the order of the page | Admins |
| `POST /publicpages/device/:device/link` | Makes a new link. The one before opens nothing any more | Admins |
| `GET /publicpages/shown` | The title, the text and the last values | The page |
| `GET /publicpages/history?reading=…&range=…&on=…` | One value over a day, a week, a month or a year | The page |

The last two need a session with `{ "page": "<the end of the link>" }` in it, which Command Center makes for every
question. That session opens one page and nothing else. The answers have no id, identity, place or note of the
device, and no id of a highlight or a sensor. They do have the time zone of the place. The last values are kept for 15
seconds and history for a minute, so many visitors are no more work than one. Closing a page works at once.

### Flows

A flow is a drawing: steps, and the wires between them. The draft can change at any time, and only a published
version runs. For every message, the API works out what each step makes of it and stores what has to be sent.
So nothing is lost when it restarts, and one system that is down doesn't hold up the others.

| Request | What it does |
| --- | --- |
| `POST /flows/try` | Takes a stored message through a draft and says what every step makes of it. Nothing is sent |
| `GET /flows/live`, `GET /flows/{id}/live` | How many messages went through, in all or along each wire |
| `GET /flows/{id}/answers`, `GET /flows/{id}/log` | What other systems said, and what came through a log step, for a day |
| `GET /flows/lost`, `POST /flows/again` | What didn't arrive after several tries, and sending it again |
| `POST /flows/{id}/past` | Sends the messages of a past period: only what the flow missed, or all |

- Code in a flow runs in a closed box, without the network, files or settings.
- What goes to another system goes through a connection. Its keys are encrypted and never sent back.
- A connection or a template is a JSON file, and you can add your own: [docs/connections.md](docs/connections.md).

## Run it

You need [Node.js 24](https://nodejs.org), [pnpm](https://pnpm.io), PostgreSQL 16 or later,
Redis 7 or later, AWS IoT Core, and [Docker](https://www.docker.com) for firmware builds.

```bash
git clone https://github.com/similie/hyphen-command-center-api.git
cd hyphen-command-center-api
pnpm install
cp env.example .env   # then fill it in
pnpm dev
```

It answers on port 1612, and makes its tables in an empty database by itself.

### Settings

| Setting | What it is |
| --- | --- |
| `JWT_CLIENT_SECRET` | Needed, and the same as in Command Center. `openssl rand -hex 32` |
| `ENV_SECRET_KEY` | Protects the saved secrets of forwarders and connections, and what a device is flashed with instead of the value of its profile. Exactly 32 characters: `openssl rand -hex 16` |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE` | A database of its own, not the one of Command Center |
| `REDIS_CONFIG_URL` | The same Redis and the same database number as Command Center |
| `MQTT_IOT_ENDPOINT`, `MQTT_IOT_PORT` | Your AWS IoT endpoint, port 8883 |
| `MQTT_SUBSCRIPTIONS` | The topics to listen to, `Hy/#` for HyphenOS |
| `SYSTEM_IDENTITY_NAME` | The name of this service on MQTT, `CommandCenter` unless you change it |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | An account that may make and remove IoT certificates |
| `AWS_IOT_POLICY_NAME` | Optional. The IoT policy new certificates get |
| `HOST_BUILDS_PATH` | Where firmware builds are kept. In Docker, a folder both the host and the container can reach |
| `FIRMWARE_REPOSITORY` | Optional, `similie/hyphen-os`. Where Hyphen looks once a day for new versions of the finished firmware. Another repository at GitHub, or the whole address of one on a server of your own that answers in the same way, such as `https://git.example.org/api/v1/repos/you/hyphen-os` on Gitea. Empty: it never looks, and you load the files by hand |
| `FIRMWARE_KEYS` | Optional. Public keys that finished firmware may be signed with, separated by commas, when you build HyphenOS with your own. Each is the text between `BEGIN` and `END` in one line |
| `COMMAND_ANSWER_SECONDS` | Optional, 60. How long a device has to answer before it counts as "no answer" |
| `AGENT_ANSWER_SECONDS` | Optional, 20. How long an agent waits for a device before it hears "no answer yet". Many programs give up after 30 |
| `ALLOWED_ORIGINS` | Optional. Other web addresses that may use this API, separated by commas. The address in the Command Center settings and the phone apps always may |
| `SERVICE_PORT`, `API_SERVICE_ROUTES` | Optional, `1612` and `/api/v2/` |
| `HYPHEN_MODULES` | Optional. Packages with modules to load, separated by commas |
| `HYPHEN_CONNECTIONS` | Optional. A folder with descriptions of services that flows can use, see [docs/connections.md](docs/connections.md) |
| `HYPHEN_TEMPLATES` | Optional. A folder with flows to start from, see [docs/connections.md](docs/connections.md) |
| `FLOW_HISTORY_DAYS` | Optional, 7. How long what went through a flow is kept. What didn't arrive stays 30 days |

The settings of the camera module are in `env.example`.

## Update an existing install

It never changes the tables of a database that is in use by itself. When a new version needs that,
the API doesn't start and says so.

1. Stop the API and make a backup of its database.
2. Look at what will happen: `npm run migrate -- --show`
3. Do it: `npm run migrate`
4. Start the API. Then update Command Center.

The update happens as a whole or not at all, and it never removes a table or a column. The first
start also makes the image of the firmware builder again, so builds have to wait for that.

**Going back to version 1.2.0 or older:** set `NODE_ENV=production` first. Without it those versions
change the tables to fit themselves at every start, which removes the newer columns and what is in them.

## Firmware

There are two ways, and the profile of a device says which one it gets:

| | Own build | Finished firmware |
| --- | --- | --- |
| Made | here, for one device, when somebody asks for it | once per version and kind of board, by [HyphenOS](https://github.com/similie/hyphen-os/blob/main/docs/signed-firmware.md), and signed |
| The id, certificate, server and WiFi of the device | inside the firmware | beside it on the board. Over USB it gets both, over the air only the firmware |
| For | your own code, other libraries, other boards | everybody who uses HyphenOS as it is |

- The finished firmware is in the table `firmware`. Hyphen only takes a file that is signed with a key it trusts (`src/services/firmware/keys.ts`), wherever the file comes from, and the board checks the same signature again.
- What a board gets beside it comes from the script of the profile: `-D CELLULAR_APN=\"{config.apn}\"` says that the setting `apn` is its APN. So a profile with an own build needs nothing more than its kind of board in `firmware`.
- A device that still has its settings inside its firmware needs one more own build with HyphenOS 0.2.0 or later, over the air or over USB. That one puts them beside it. Before that, `POST /devices/ota` refuses the finished firmware for it.
- `POST /devices/settings` sends a device another WiFi or APN without new firmware. It tries them for up to half an hour and goes back when it can't reach the server. Only when it says that it kept them, they also count for the next flash. Its server, certificate and SIM PIN can't change this way.
- An APN that somebody sets next to the device with the phone app counts for the next flash too, once the visit has arrived and the device says in its heartbeat that it kept it.

## Who may use what

Every request needs a session from Command Center, except the download of firmware by a device.
One table says which role may use which route: `src/middleware/access.ts`. A route that isn't in it is
closed to everyone.

An agent comes in through Command Center, which checks its key or its sign-in, and gives it a session for one call. That
session opens `POST /api/v2/mcp` and nothing else. What an agent can use is in `src/services/agents/tools.ts`.

| The connection may | Tools | Label in the protocol |
|---|---|---|
| `look` | Seven that read, one of them a variable on the device itself | `readOnlyHint` |
| `safe` | Also `run_safe_function`, for functions that people marked as safe | not destructive |
| `all` | Also `run_function`, for those that need approval | `destructiveHint` |

Labels are hints to the program of the agent. What holds here, whatever it does:

- Nothing reaches a device until an admin turns that on: `PUT /agents/rules` with `{"control": true}`. It is
  asked again just before an order leaves.
- A function is *safe*, *needs approval* or is *not for agents*, in `agents` of its description. Without a
  choice it needs approval. One with a secret, or that isn't listed under Controls, is never for agents.
- An order is for one device, and isn't sent to one that is offline unless the agent says how long it may
  wait. The same order isn't sent twice while the first one waits for its answer.
- Each connection gives 10 orders and does 60 look-ups in a minute, unless an admin changes that.
- `POST /agents/stop` stops all agents and cancels what still waits. Every manager can do that, and only an
  admin lets them in again.
- `GET /agents/{id}/calls` has what an agent did in the last 90 days, without the values it wanted to send.

An app is a program that an admin gave a key, such as one that keeps the readings in its own database. It also
comes in through Command Center, with a session for one call that names the app and no person. That session opens
`/api/v2/apps/v1/` and nothing else, and nobody else gets in there. What it can ask is in `src/services/apps/read.ts`:

- An app with sites only hears of their devices. About any other it gets the same answer as about one that isn't there.
- It never gets people, settings, keys or certificates.
- Each app has 600 calls a minute, over all copies of the API, as many again to listen, and 60 orders to devices.
- Programs of others count on these addresses and shapes, so they only ever get more. Anything else needs a `v2`
  beside it. The same shapes are in `src/types.ts` of the SDK.

An app can also listen, see `src/services/apps/listen.ts`. It asks `POST /apps/v1/listeners/{name}` again and again,
and each answer waits up to 25 seconds until something happens. What happened is in the table `event`, in one order
for all copies of the API, and `event_listener` has how far each program is:

- A message and its event are stored together or not at all. So are a problem that starts or ends and its event.
- Nobody gets a place in that order before the one before it can be seen. So a program that is done up to a place
  has missed nothing before it. This is why messages are stored one after another (`src/services/events.ts`).
- Once a minute, Hyphen looks which devices went silent or came back.
- Events stay for 30 days. A listener that comes back later is told from when until when it missed something.

An app can ask a device for a variable, and run functions when an admin allowed that, see `src/services/apps/orders.ts`.
It gives an order with `POST /apps/v1/devices/{device}/orders`, sees what came of it with `GET /apps/v1/orders/{id}` and
takes back one that still waits with `DELETE /apps/v1/orders/{id}`:

- The program makes up the `id` of an order. When it asks again with the same one, that is still one order.
- Nothing is sent to a device that is offline, unless the order says how many minutes `later` it may still go out.
  Within that time, a function that is described as safe to repeat also goes out again when no answer came.
- What isn't for agents isn't for apps either. A function that nobody described can be run by an app.
- `meta.app` of an order says which app gave it. What came of it is an event `answer` for that app only, stored together
  with the order.
- `DELETE /apps/{id}/orders` cancels what still waits. Command Center asks for that when an admin pauses an app, ends it or
  lets it do less.

## Work on it

```bash
pnpm dev                                 # starts again after every change
pnpm build                               # types
node test/run.mjs                        # every test
node test/run.mjs test/access.test.mjs   # one file
```

The tests need Docker with the images `postgres:16-alpine`, `redis:7-alpine` and `python:3.11-slim`,
and start a PostgreSQL and Redis of their own. AWS, MQTT and Docker builds are stand-ins, so nothing
reaches a real service or device. They refuse to run in a folder with a `.env`.

| Folder | What is in it |
| --- | --- |
| `src/controllers` | The routes, under `/api/v2/` |
| `src/middleware` | Who may use them, and what a request has to say |
| `src/models` | The tables |
| `src/services` | The work: messages, commands, forwarders, flows, problems, firmware |
| `src/connections` | The services that flows can use, one JSON file each |
| `src/templates` | Flows to start from, one JSON file each |
| `src/migrations` | What an existing database needs when a model changes |
| `build-system` | The image that builds firmware |
| `test` | The tests |

- When you change a model, also add a line to `src/migrations/index.ts`. That list is how an install knows that it needs the update.
- The sensors, highlights and command descriptions of a new install are in `src/services/starters.ts`. They are written once and stay deleted when somebody deletes them.
- A service that flows can send to or ask needs a JSON file, and no code when it has a web API: [docs/connections.md](docs/connections.md).
- When Redis restarts, the API waits for it and goes on.
- You can add a service of your own as a package, with [`@similie/hyphen-command-server-types`](https://www.npmjs.com/package/@similie/hyphen-command-server-types) and `HYPHEN_MODULES`.

## Related projects

| Project | What it is |
| --- | --- |
| [Hyphen Command Center](https://github.com/similie/hyphen-command-center) | The web app, and the phone app for work next to a device |
| [HyphenOS](https://github.com/similie/hyphen-os) | The firmware we use for our own stations |
| [Hyphen Connect](https://github.com/similie/hyphen-connect) | The library that connects an ESP32 to Hyphen |
| [Hyphen Elemental](https://github.com/similie/hyphen-elemental) | The boards we designed for HyphenOS |
| [Ellipsies](https://github.com/similie/ellipsies) | The framework under this API |

## Contributing

Fork the repository, make a branch, and open a pull request that says what you changed. New
behaviour needs a test.

## License

GNU General Public License v3, with additional terms for commercial use. Community and nonprofit
use is open and encouraged. For commercial or for-profit use, hosted services or derived works, you
need a commercial license: [licensing@similie.org](mailto:licensing@similie.org). See
[`LICENSE`](LICENSE).

© 2025–2027 [Similie](https://similie.com), [info@similie.org](mailto:info@similie.org)
