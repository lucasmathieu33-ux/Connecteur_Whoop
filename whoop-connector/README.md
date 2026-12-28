# Whoop connector for Claude

A small personal MCP server that lets Claude read your Whoop data: recovery, HRV, sleep, strain and workouts. It runs on your own Cloudflare account, with your own Whoop app. It is read-only.

This is a personal project, not affiliated with Whoop, Cloudflare or Anthropic.

## What Claude can read

| Tool | Contents |
|---|---|
| `whoop_summary` | One row per day: recovery, HRV, resting heart rate, sleep, strain, plus averages |
| `whoop_sleep` | Details of nights and naps: stages, debt, disturbances, efficiency |
| `whoop_workouts` | Workouts: sport, duration, strain, heart rate, minutes in each zone |
| `whoop_measurements` | Height, weight, maximum heart rate |

The first three accept `days`, from 1 to 90.

## Installation

You need a Whoop account, a Cloudflare account and a Claude account. In the steps below, `<address>` is your Worker's address, such as `https://worker-name.your-account.workers.dev`.

### 1. Cloudflare

1. In **Workers & Pages**, create a Worker from the Hello World example.
2. Open **Edit code**, replace everything with the contents of [`worker.js`](worker.js), then click **Deploy**.
3. Create a **Workers KV** namespace and a **D1** database, with any names you like.
4. In the Worker's settings, under **Bindings**, add the KV namespace as `OAUTH_KV` and the D1 database as `DB`.
5. Open `<address>`: the page lists the missing settings and the two addresses you will need.

### 2. Whoop

1. Create an app in the [Whoop developer dashboard](https://developer-dashboard.whoop.com).
2. Select the six read scopes: `read:recovery`, `read:cycles`, `read:sleep`, `read:workout`, `read:profile`, `read:body_measurement`.
3. Set `<address>/callback` as the Redirect URL.
4. In the Worker's settings, add the Client ID and Client Secret as `WHOOP_CLIENT_ID` and `WHOOP_CLIENT_SECRET`, using the **Secret** type.

### 3. Claude

1. In Claude's connectors, add a custom connector with the address `<address>/mcp` and OAuth sign-in.
2. Connect with your Whoop account **right after installing**: the first account to connect becomes the only one allowed.

## Security

- This repository contains no keys and no health data. Your keys stay in your Worker's secrets, and the Whoop token in your D1 database.
- Every read requires an access token, obtained by signing in with the owner's Whoop account. Other Whoop accounts are refused.
- Only Claude's callback addresses are accepted when a client registers.
- The data that is read is sent to Claude so it can answer you.
- Never publish your Client Secret, not even in a screenshot. If it leaks, replace it in Whoop, then in Cloudflare.

To shut everything down, delete the Worker, the KV namespace and the D1 database, then the Whoop app.

## Changing the code

The readable code is in `source/src`. `worker.js` is the compiled version to paste into Cloudflare.

```sh
cd source
npm install
npm run build
npm test
```

The tests use a fake Whoop server and made-up data.

`worker.js` includes Cloudflare's [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), under the MIT license: see [`THIRD-PARTY-LICENSES.txt`](THIRD-PARTY-LICENSES.txt).
