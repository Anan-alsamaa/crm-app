# Multi-tenant CRM: one application, a database per client

Status: design, agreed with the owner on 9 Dec 2026. Nothing here is built on AWS yet,
and nothing may be without the owner's approval for that step.

## What the owner asked for

- Sell the CRM to outside companies ("clients" or "tenants"). Each client has its own
  admin portal and agent portal and never sees another client's data.
- One application: adjust the version we run today. No separate copies of the code.
- One source of truth to onboard clients from.
- A separate database per client.
- We (Anan) are simply client number one. Nothing changes for us while this is built.

## Words

| Word | Meaning |
|---|---|
| Client (tenant) | A company that buys the CRM. Has its own users, customers and data. |
| Platform | The software layer we run for all clients: code, portals, shared services. |
| Vendor | Unchanged meaning: a commerce platform a client sells through (Yiji today). Lives inside a client. |
| Registry | The source of truth: the list of clients and their settings. |

Hierarchy: client -> vendors (Yiji, ...) -> brands -> stores (branches).

## Architecture

```
                 crm.client-a.com   crm.client-b.com   crm.anan.sa (us)
                        \                 |                 /
                         one admin / agent portal build (static)
                                          |
                     looks up "which client is this hostname?"
                                          |
                    +---------- Registry (source of truth) ----------+
                    | client id, name, hostnames, branding, timezone,|
                    | phone format, language, add-ons, Directus URL  |
                    +------------------------------------------------+
                                          |
     shared services (socket-gateway, workers, ai-gateway): one deployment,
     each request/job carries its client id; the service uses that client's
     Directus + token, Redis key prefix and queue prefix
                                          |
        Directus (client A) -> DB A   Directus (client B) -> DB B   Directus (us) -> our DB
```

Why a Directus per client: one Directus process serves exactly one database. "One server,
a database per client" therefore means our shared services and portals talk to a small
Directus process per client. How those processes are hosted (one ECS service per client,
or several containers on one host) is an AWS decision for the owner, see "Needs owner
approval" below.

## The registry

A `tenants` collection in a platform database that only the platform owner can reach.
One row per client:

- `id` (slug, e.g. `anan`), `name`, `status` (onboarding / active / suspended)
- `hostnames`: the portal and widget addresses that belong to this client
- `directus_url` (internal) and a service-token reference (the secret stays in AWS
  Secrets Manager / task env, never in the row)
- branding: product name, logo file, brand colour
- locale: timezone (default Asia/Riyadh), phone format (country code, local prefix),
  default language
- add-ons: `yiji`, `sarapos`, `marketing`, `ai` (on/off each)

The portals fetch a small public slice (name, logo, colour, languages, add-ons,
Directus URL) by hostname at start-up. Services load the full list at boot and refresh it.

## Onboarding a client (the target flow)

1. Owner fills the "Clients" page in the platform console.
2. The onboarding job creates the client's database, applies our schema and roles
   (the same bootstrap we use for staging), creates the client's first Administrator,
   and stores the row as `onboarding`.
3. The client's Directus is started (hosting step, owner-approved).
4. Owner points the client's hostname at us; status becomes `active`.

## What changes in the code

| Area | Today | Multi-tenant |
|---|---|---|
| Portals | Directus URL baked in at build time | Resolved from the registry by hostname |
| Branding | "Sara CRM", logo, indigo baked in | From the client's row |
| Timezone / phone | Riyadh and `05...`/`+966` built in | From the client's row |
| Yiji, SaraPOS, marketing | Always present | Add-ons; hidden when off |
| socket-gateway | One Directus URL + token | Client chosen per connection (from the login token / hostname) |
| workers | One Directus, one queue prefix | Every job carries the client id; queue + Redis prefix per client |
| ai-gateway | One Directus | Client per request |
| Release | One deploy | Unchanged: one build serves every client; schema bootstrap runs per client DB |

## Build order

Each step is its own PR, test first, staging first, and with our settings it must behave
exactly as today (Yiji release checks stay green).

1. Client settings type + our own settings as the default (shared-types), with tests.
2. Portals read branding, timezone, phone format and add-ons from the settings.
3. Yiji, SaraPOS and marketing behind add-on switches.
4. Services become client-aware (client id on every socket connection, job and request;
   per-client Directus client, queue prefix and Redis prefix). Our deployment runs as
   the single client `anan`.
5. Registry + onboarding job, proved locally with two clients in Docker (two Directus,
   two databases): data of one is never visible to the other.
6. Hosting the second client's Directus on AWS: proposal with cost, owner approval.

## Needs owner approval (never done without it)

- Any AWS action for this: new databases on RDS, ECS services or task definitions,
  S3, CloudFront, DNS, IAM, secrets, accounts.
- Whether clients run in our AWS account or theirs (open question).
- Directus licence: Directus 11 is under BSL, free only below US$5M total finances.
  Confirm before selling.
