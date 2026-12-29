# Add a service that flows can use

A flow sends messages to other systems, and asks them, through **connections**. A service is
described in one JSON file. Hyphen makes the form of the connection and the step in the flow from
it, so a service with a web API needs no code.

`web.json`, `mqtt.json` and `parabl.json` in `src/connections` are made the same way. To add your
own without changing Hyphen, put the file in a folder and name that folder in `HYPHEN_CONNECTIONS`.
A file with a mistake is left out when the API starts, and the log says why.

```json
{
  "format": 1,
  "name": "weather",
  "title": "Weather",
  "fields": [{ "key": "place", "title": "Place" }],
  "signIn": { "kind": "headers", "fields": [{ "key": "x-key", "title": "Key" }] },
  "actions": [
    {
      "name": "report",
      "title": "Report a value",
      "fields": [{ "key": "value", "title": "Value" }],
      "request": {
        "method": "POST",
        "url": "https://weather.example/v1/{{ connection.place }}",
        "body": { "station": "{{ device.name }}", "value": "{{ step.value }}" }
      },
      "limits": { "tries": 5, "perSecond": 10, "seconds": 15 }
    }
  ]
}
```

| Part | What it says |
| --- | --- |
| `fields` | What a connection asks for once |
| `signIn` | `none`, `bearer`, `basic` or `headers`, or a list to choose from. `headers` without `fields` lets people name them. These values are encrypted, and nobody can read them again |
| `actions` | What a step can do with the connection |
| `uses` | `["send"]`, `["ask"]` or both. Asking waits for the answer before the message goes on. Without it an action only sends |
| `fields` of an action | What the step asks for. People can use values from the message in it |
| `request` | `method`, `url`, `query`, `headers`, `body`, and `as` for how the body is written: `json`, `form` or `text` |
| `publish` | `topic` and `message`, for the message broker of this Hyphen |
| `limits` | How often a message is tried, how many go out in a second, and how long an answer may take |

**Fields** have a `key` and, if you like, a `title`, `hint`, `default` and `"optional": true`. Their
`kind` is `text`, `number`, `yes-no`, `choice` (with `choices`), `address`, `path`, `topic`, `pairs`
or `json`. A secret is only possible in `signIn`, because flows are exported and shared.

**Values** go in as `{{ message }}`, `{{ message.payload.t }}`, `{{ step.… }}`, `{{ connection.… }}`,
`{{ device.name }}`, `{{ device.identity }}`, `{{ device.site.name }}`, `{{ received.topic }}` and
`{{ received.at }}`. On its own a value stays what it is, so a number stays a number.

The host in `url` is fixed, or comes from a field of the connection with the kind `address`. No
message can lead a request, and what signs in with it, to another host. With a `default` it is out of
the way for most people, and somebody who runs the service on their own server writes theirs. See
`address` in `src/connections/parabl.json`.

## What comes back

The answer to something that was sent can go on, in two ways:

- **In the same flow.** A step after a `send` gets its answer, once it arrived.
- **In another flow** that starts with `{ "from": { "kind": "connection", "id": "…" }, "topics": [] }`.
  It gets every answer of that connection, whichever flow sent the message.

An answer in JSON becomes the message, and anything else a text. Each item of a list goes on as a
message of its own, up to 1,000, unless the step has `"whole": true`. After an empty list nothing goes
on. Without an answer the message goes on as it was sent, and so it does after `publish`, which has
none. `{{ device.… }}` is still the device that sent the first message. Highlights are not there in a
flow that starts from answers, because they say what a device means.

A flow whose answers would come back into it, also through other flows, can't be published.

`GET /flows/{id}/answers?step=…` has the last 20 answers of a step, with what was sent, the status and
the time it took, also of tries that failed. They are only in Redis and gone after a day, with `•••`
for what signs in and at most 32 KB of each.

## Trying again

An answer of 5xx, 408, 425 or 429, or none at all, is tried again after 10 seconds, 1, 5 and 30
minutes, and 2, 6 and 12 hours, as often as `tries` says. Each destination of a flow does that by
itself. Any other refusal is final. What doesn't arrive in the end stays on a list, and can be sent
again. It then goes on where it stopped, or through the changed flow when something before that step was
changed. What comes after another answer always goes on where it stopped, so nothing is sent twice.
A message can arrive twice when the other side took it but its answer got lost.

## Trying a flow

A trial shows the request that an action would make, with `•••` for what signs in, and never sends it.
An action that asks is only used when somebody says so. After a step that sends, the trial goes on with
the last real answer, or with one that somebody writes. For a package with code it shows the values
that the function would get.

## Addresses inside your own network

The server can reach machines that people can't, such as its database. That is why addresses inside
its network are refused, until an admin allows one on the connection: `PUT /connections/{id}/inside`
with `{ "addresses": ["192.168.1.20:1880"] }`.

## A drawing to start from

A template is a drawing that somebody can take, such as `src/templates/parabl.json`. Command Center
offers it under "Create a flow", asks for the connections that it needs, and opens it on a trial.
Put your own in a folder and name that folder in `HYPHEN_TEMPLATES`.

```json
{
  "format": 1,
  "name": "warm-to-weather",
  "title": "Warm readings to Weather",
  "about": "Only what is above 25 degrees",
  "notes": "For the notes of the flow",
  "document": {
    "format": 1,
    "start": { "from": { "kind": "everything" }, "topics": ["Hy/Post/Black"] },
    "steps": [
      { "id": "warm", "kind": "condition", "settings": { "match": "all", "tests": [{ "value": "{{ message.payload.t }}", "is": "above", "than": 25 }] } },
      { "id": "report", "kind": "send", "settings": { "connection": "weather", "action": "report", "values": { "value": "{{ message.payload.t }}" } } }
    ],
    "wires": [{ "from": "start", "to": "warm" }, { "from": "warm", "out": "yes", "to": "report" }]
  }
}
```

`document` is the `draft` of a flow, so you can draw it first and take it from `GET /flows/{id}`. Two
things are different: `connection` is the name of a service, and it starts from `everything`, because
a site, a device or a highlight is of one install only. Steps that use the same service share a
connection. A template that couldn't run is left out when the API starts, and the log says why.

## With code, for a database for example

A package from `HYPHEN_MODULES` adds the same description, without `request` or `publish`, together
with a function for each action:

```js
export default {
  name: "my-database",
  init({ addService }) {
    addService(definition, {
      "insert-row": async ({ connection, secrets, step, message, device, received, signal }) => {
        // What it gives back is the answer. An error is tried again,
        // unless it has `again: false`.
      },
    });
  },
};
```
