# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

## 2.6.0 (2027-01-02)

Goes together with Command Center 2.6.0. The database needs no update after 2.5.0.

### Features

* A device can ask for the rest of its firmware after the connection broke off: `GET /devices/ota/:deviceId/:buildId` understands `Range: bytes=1000-` and answers with 206. Without it nothing changes. HyphenOS uses it from 0.2.2 on

### Changes

* The key in an order to update is good for 90 minutes instead of 15, still for this one file and this one device. A device that is offline gets the order as long as before, for 15 minutes

### Fixes

* An own build is no longer removed after it was sent once. It stays until its device says that it runs it, or until the key has ended
* Builds that nobody fetched are removed after a while. They hold the private key of their device and stayed on the server for good

## 2.5.1 (2027-01-02)

Goes together with Command Center 2.5.1. The database needs no update after 2.5.0.

### Features

* An elevation that GPS measured with fewer than 16 satellites is no longer thrown away. It waits as `rough` in `meta.position` of the device until somebody accepts it. Apps, agents and flows only get it after that

### Fixes

* A device that looks for its place again and hears fewer satellites this time keeps the elevation it has, as long as it didn't move by more than 50 metres
* An elevation by GPS is removed when somebody moves the device on its page. Until now it stayed there

## 2.5.0 (2027-01-02)

Goes together with Command Center 2.5.0. **Before you start it:** make a backup of the database and run `npm run migrate`. It adds the table `firmware`, the
column `firmware` to `device_profile`, the column `elevation` to `device`, and descriptions of two functions. Devices, profiles and messages stay as they are.

### Features

* **Finished firmware:** HyphenOS 0.2.0 and later comes built once for every board of a kind, and signed. Hyphen looks for new versions once a day, or takes a file by hand, and only keeps one that is signed with a key it trusts. The board checks the same signature again. A profile says whether its devices get it. Until then every device gets an own build, as before
* What belongs to one board, such as its certificate, its server and its WiFi, is written beside the firmware over USB. Over the air only the firmware is sent
* `POST /devices/settings` sends a device another WiFi or APN without new firmware. The device goes back by itself when it can't reach the server with them. What works also counts for the next flash. It needs HyphenOS 0.2.0
* A device with GPS finds its own place with the function `getPosition` and is put there on the map, with its elevation when it heard enough satellites
* `elevation` of a device, in metres above the sea, can also be typed in. One that was typed in stays when the device looks for its place. It comes with `lat` and `lng` wherever devices are read, also for apps, agents and flows
* `FIRMWARE_REPOSITORY` and `FIRMWARE_KEYS` are for your own versions of HyphenOS. Both are optional, see the README

### Changes

* An APN that somebody set next to the device with the phone app counts for the next flash, once the device says that it kept it
* `setApn` is described with everything a device can answer. A description that you changed yourself stays
* When somebody moves a device to another place without giving an elevation, one that came from GPS is removed

## 2.4.0 (2027-01-01)

Goes together with Command Center 2.4.0. **Before you start it:** make a backup of the database and run `npm run migrate`. It adds three tables, `reading_hour`,
`reading_fill` and `public_page`, and the column `over_time` to `highlight`. Messages stay as they are.

### Features

* A device shows a reading over a day, a week, a month or a year, and everything before, in the time zone of its site: `GET /devices/history`
* A highlight says what it is over a longer time: an average with the lowest and the highest, or a total. Highlights that were bars become a total
* The readings of every hour are counted as they come in. What was there before is counted in the background after the update, one device at a time. Readings marked as maintenance and values that mean "no reading" don't count
* A device can have a page for people without an account. Admins set it up with `PUT /publicpages/device/:device`, and Command Center reads it with a session that opens one page and nothing else. It is closed for every device until then

### Changes

* A reading that arrives late counts when it was measured, and only once when a device sends it again. One that says it is from the future counts when it arrived, or not at all when it is marked as late

### Fixes

* The answer of a function is shown without the unit of its input

## 2.3.0 (2027-01-01)

Goes together with Command Center 2.3.0. **Before you start it:** make a backup of the database and run
`npm run migrate`. It adds two tables, `event` and `event_listener`, and changes nothing else.

### Features

* Programs of your own, called apps, read sites, devices, readings and problems with a key. An app can be limited to some sites, and it never gets people, settings or keys
* An app can listen to what happens: readings, heartbeats, devices that go silent or come back, and problems. When it was away it first gets what it missed, up to 30 days back
* An app can ask a device for a variable, and run functions when an admin allowed that. When a connection breaks, the program can ask again without giving the order twice. A device that is offline gets it later only when the program says so
* The record of an order says which app gave it

### Changes

* A device that goes silent or comes back is kept as an event, once a minute. Events are removed after 30 days

## 2.2.0 (2026-12-31)

Goes together with Command Center 2.2.0. **Before you start it:** make a backup of the database and run
`npm run migrate`. It adds one table and changes nothing else. There is no version 2.1 of the API.

### Features

* A device keeps settings of its own for flashing, such as the WiFi of its site. A build uses them instead of the values of its profile
* A setting of a profile can be a password. Once it is kept for a device, nobody can read it again, and it stays out of the log of a build. Keeping settings needs an `ENV_SECRET_KEY` of exactly 32 characters

### Fixes

* The firmware builder uses the ESP32 platform 6.12.0, which HyphenOS compiles with. The newest one stopped every build in a new install. The first start makes the image of the builder again, so builds wait for that
* The profile a new install starts with names library versions that exist. In an install from before, look for `envirodiy/SDI-12@2.1.4` in the build script of your profiles: PlatformIO no longer has it. `https://github.com/similie/Arduino-SDI-12.git#v2.3.3` takes its place

## 2.0.2 (2026-12-30)

The database needs no update after 2.0.1.

### Features

* Devices may send MessagePack instead of JSON, which is about a fifth smaller. It becomes JSON as soon as it arrives, so flows, forwarders and pages work as before. Numbers of up to six digits stay exactly as they were

## 2.0.1 (2026-12-30)

The database needs no update after 2.0.0.

### Features

* A device may send a reading again when nobody confirmed it. It is stored once and goes through the flows and forwarders once, going by the `__id` that HyphenOS gives every reading
* A new install takes parts of an hour for `setTimezone`, from -12 to 14, and knows the function `forgetPhones`. In an install from before, change the range of `setTimezone` in Command Center under Profiles, Functions. A device needs HyphenOS 0.1.6 for it

## 2.0.0 (2026-12-30)

Goes together with Command Center 2.0.0. **Before you start it:** make a backup of the database and
run `npm run migrate`, see "Update an existing install" in the README.

### Changed for people who use the API

* One table says which role may use which route, `src/middleware/access.ts`
* The API needs `JWT_CLIENT_SECRET` to start, with the same value as in Command Center
* Pages in a browser call the API through Command Center. List other web addresses in `ALLOWED_ORIGINS`
* The API no longer changes the tables of a database that is in use by itself
* Changing or deleting several records at once needs a filter, and a new record can't have the id of another
* A certificate is renewed for one device at a time, by its `id`
* A forwarder sends to the topics of other systems, not to the ones that devices listen to
* The log has the topic and the size of a message, not what it says
* An answer about a mistake no longer has a `stack`. Start the API with `NODE_ENV=development` to see it
* A build of the firmware that fails says so, and leaves no empty file to download
* The builder of the firmware gets the libraries first and builds after that. Its image is made again at the first start
* Redis no longer keeps the messages that are dealt with. The first start clears the old ones

### Features

* Sites, the sensor library, sensors per pin, and settings per device
* Highlights: you say which values matter and where they come from, for any device
* Commands and values asked from a device are kept with their outcome
* Device problems, from when they start until they end, and one email for what starts together
* The last 24 hours of the fleet in half hours
* Forwarders for one device, a site or a sensor, and templates with steps in a fixed order
* Visits to devices, and a pairing key per device for the phone app
* Carries on when Redis restarts
* Counts the messages of four weeks without reading all of them, and has an index for heartbeats
* Flows: a message from a device goes through steps and on to one or more places. People draw them in Command Center
* Each destination of a flow is tried again by itself. What doesn't arrive is on one list, `GET /flows/lost`, and can be sent again with `POST /flows/again`
* `POST /flows/try` takes a stored message through a draft and says what every step makes of it. Nothing is sent
* `GET /flows/live` counts what goes through every flow, and `GET /flows/{id}/live` what went along each wire
* The answer to something that was sent can go on, to the next step or into another flow
* `GET /flows/{id}/answers` has the last answers of a step that sends, for a day
* A step that writes down what comes through it, for who builds a flow. `GET /flows/{id}/log` has the last 50 of each step for a day, also what code writes with `console.log`
* `POST /flows/{id}/past` sends the messages of a past period through a flow: only what it missed, or all
* Drafts and published versions, and a way back to an earlier one
* Connections, with what signs in there encrypted. A service is described in a JSON file, see `docs/connections.md`
* Flows to start from, as JSON files: `GET /flows/templates`. The first one sends the readings of HyphenOS devices to Parabl, at its usual address or on your own server
* Agents such as Claude can look at the fleet, over the Model Context Protocol: `POST /mcp`, with the new package `@modelcontextprotocol/server`. Tools find devices, values, payloads and orders. Agents come in through Command Center, which checks their key or their sign-in
* Agents can read variables and run functions, once an admin allows it: `GET` and `PUT /agents/rules`, `POST /agents/stop`, `GET /agents/{id}/calls` and `DELETE /agents/{id}/orders`. Functions have a new field `agents`: `safe`, `ask` or `never`
* Code in a flow runs in a closed box, with the new package `quickjs-emscripten`

### Removed

* The packages `class-validator`, `crypto-js`, `fs-extra`, `ioredis`, `redlock` and `typedoc`, which nothing used

## [1.2.0](https://github.com/similie/hyphen-command-center-api/compare/v1.1.0...v1.2.0) (2026-01-03)


### Features

* updated to support plugin system ([70c9d7a](https://github.com/similie/hyphen-command-center-api/commit/70c9d7a40d9d96ea260ae64a1244e4d444958d2f))

## 1.1.0 (2025-11-09)


### Features

* basic functionality ([4125684](https://github.com/similie/hyphen-command-center-api/commit/412568455c86675595901ac71c1b310a691a0e7f))
* forwarders complete ([3f09fe3](https://github.com/similie/hyphen-command-center-api/commit/3f09fe30028268e5dd6819c391faabbdec8671b8))
* local device flashing and sensor management ([601e32f](https://github.com/similie/hyphen-command-center-api/commit/601e32f5047509165b22a5f968b85120a7e8a183))


### Bug Fixes

* corrected multi-sensors on device ([7b12385](https://github.com/similie/hyphen-command-center-api/commit/7b12385131961687e1f57db65994af02082297ab))
