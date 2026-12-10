# Syncline

**Offline-first synchronization for React Native and Expo applications with Node.js, Express, TypeORM and MySQL.**

Syncline is a synchronization library designed for applications that need to operate reliably without a continuous internet connection.

It uses a local-first architecture, allowing applications to read and write data locally while synchronizing changes with a remote server whenever connectivity is available.

The synchronization engine handles duplicate operations, concurrent updates, conflict resolution and incremental data exchange, keeping multiple clients consistent without requiring the application to manage these mechanisms manually.

[![CI](https://github.com/GuilhermeRisson/syncline/actions/workflows/ci.yml/badge.svg)](https://github.com/GuilhermeRisson/syncline/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@synclinejs/client?label=%40synclinejs%2Fclient)](https://www.npmjs.com/package/@synclinejs/client)
[![license](https://img.shields.io/npm/l/@synclinejs/client)](LICENSE)

**Current version:** `v0.1.0`  
**Status:** Core, client and server implementations completed. Unit, integration and end-to-end tests passing.

## Why Syncline?

Applications used in environments with unreliable connectivity need more than a conventional API integration.

When a connection is interrupted, changes must remain available locally. When connectivity returns, pending operations must be delivered without creating duplicate records or overwriting changes made by other users.

These challenges become especially relevant in applications used by sales representatives, field technicians, delivery teams and other professionals who frequently work offline.

Syncline addresses these problems through a local-first synchronization architecture, providing:

- **Offline data access:** applications can read and modify data without an internet connection.
- **Reliable operation delivery:** pending changes are stored locally and synchronized when connectivity returns.
- **Idempotent synchronization:** repeated requests do not apply the same operation more than once.
- **Conflict resolution:** concurrent changes are reconciled at the field level.
- **Incremental synchronization:** clients retrieve only records that have changed since their last synchronization.
- **Automatic retries:** temporary connection failures are handled through exponential backoff with jitter.

## Architecture and synchronization flow

Syncline separates synchronization responsibilities between three main components:

- **Core:** provides the Hybrid Logical Clock implementation, conflict resolution and protocol definitions.
- **Client:** manages local changes, the operation outbox and communication with the server.
- **Server:** receives client operations, resolves conflicts, persists changes and provides incremental updates.

The application interacts primarily with the local database. Synchronization happens independently in the background.

### Synchronization lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant App as React Native App
    participant DB as Local SQLite
    participant Client as SyncClient
    participant API as Express Server
    participant MySQL as MySQL Database

    rect rgba(59, 130, 246, 0.12)
        Note over U,DB: Local operation (offline or online)
        U->>App: Updates a task
        App->>Client: write("tasks", "t1", { done: true })
        Client->>DB: Save row and operation to outbox
    end

    rect rgba(34, 197, 94, 0.12)
        Note over Client,MySQL: Push pending operations
        Client->>API: POST /sync/push
        API->>MySQL: Validate, deduplicate and merge
        MySQL-->>API: Persisted changes
        API-->>Client: Operation acknowledgements
        Client->>DB: Remove acknowledged operations
    end

    rect rgba(168, 85, 247, 0.12)
        Note over Client,MySQL: Pull remote changes
        Client->>API: GET /sync/pull?since=cursor
        API->>MySQL: Retrieve changes after cursor
        MySQL-->>API: Updated rows and sequence
        API-->>Client: Incremental changes
        Client->>DB: Merge changes and update cursor
    end

    opt Connection unavailable
        Client--xAPI: Request fails
        Client->>Client: Schedule retry with exponential backoff
    end
```

### Core mechanisms

**Local-first writes and transactional outbox**

All application reads and writes are performed against the local SQLite database. Every modification is persisted together with its corresponding synchronization operation in a single database transaction.

This ensures that a local change cannot be committed without its corresponding operation being recorded for future synchronization.

**Idempotent operation delivery**

Each operation receives a unique identifier (`opId`). The server keeps track of previously processed operations and ignores duplicates.

If a request reaches the server but its response is lost, the client can safely resend the operation without applying the same change again.

**Field-level conflict resolution**

Syncline uses Hybrid Logical Clocks (HLC) to determine the order of concurrent updates.

Each field maintains its own clock, allowing independent changes to the same record to coexist. When two clients modify different fields, both changes are preserved.

When the same field is modified by multiple clients, the update with the most recent HLC takes precedence.

Deletions follow a delete-wins policy, ensuring that a deleted record cannot be restored by a concurrent update.

Reference: [Hybrid Logical Clocks](https://cse.buffalo.edu/tech-reports/2014-04.pdf).

**Incremental synchronization**

Every server-side write receives a globally increasing sequence number (`_seq`).

Clients store the last synchronized sequence as a cursor. During subsequent pull operations, the server returns only records with a sequence greater than that cursor.

This avoids transferring the entire dataset during every synchronization cycle.

**Retry strategy**

When a push fails, the pending operations are scheduled for a new attempt using exponential backoff with full jitter.

Each retry waits a random time between zero and an exponentially growing cap (up to 1s, 2s, 4s...), limited to 5 minutes by default. The randomness prevents many devices from retrying at the same moment when the server comes back.

If a pull fails, synchronization simply stops. The saved cursor ensures that the next cycle resumes from where it left off.

**Clock skew protection**

To prevent devices with incorrectly configured clocks from dominating conflict resolution, the server validates incoming HLC timestamps.

Operations exceeding the configured future timestamp threshold are rejected. The default tolerance is five minutes.

## End-to-end testing

Syncline includes an end-to-end test suite that validates synchronization behavior across multiple independent clients.

The test environment starts a real Express server connected to MySQL and two clients, each with its own SQLite database and independently controlled network connectivity.

The scenarios simulate offline modifications, concurrent updates, interrupted requests and server failures.

| Scenario | Expected behavior |
|---|---|
| Two clients modify different fields of the same record offline | Both changes are preserved |
| Two clients modify the same field, with B having the later clock | B's value takes precedence |
| A's operation reaches the server after B's operation | B's value still takes precedence |
| One client deletes a record while another modifies it | The record remains deleted |
| The server processes a push but the response is lost | Retrying does not duplicate the operation or rewrite the record |
| The server remains unavailable across three attempts | The outbox is preserved and synchronization resumes when the server returns |
| A device clock is one hour ahead | The operation is rejected with `clock_too_far_ahead` |
| A pull arrives while a newer local modification is pending | The local modification is preserved and subsequently synchronized |

In addition to these scenarios, the merge implementation is covered by property-based tests using [fast-check](https://fast-check.dev/).

These tests execute the same operations in randomized orders to verify that the resulting state remains consistent regardless of operation delivery order.

## Getting started

### Installation

```bash
# server
npm install @synclinejs/server express typeorm mysql2 reflect-metadata

# client
npm install @synclinejs/client better-sqlite3
```

### Server setup

Configure a TypeORM data source and mount the synchronization router.

```ts
import express from "express";
import { DataSource } from "typeorm";
import { createSyncRouter, syncEntities } from "@synclinejs/server";

const dataSource = new DataSource({
  type: "mysql",
  url: process.env.DATABASE_URL,
  entities: [...syncEntities /*, your entities */],
});

await dataSource.initialize();

const app = express();

app.use(express.json());
app.use(createSyncRouter({
  dataSource,
  tables: ["tasks"],
}));

app.listen(3000);
```

Before processing the first push request, initialize the synchronization counter:

```sql
INSERT INTO sync_counter (id, value) VALUES (1, 0);
```

### Client setup

Create a local SQLite storage instance and configure the synchronization client.

```ts
import Database from "better-sqlite3";
import {
  BetterSqliteStorage,
  HttpTransport,
  SyncClient,
} from "@synclinejs/client";

const storage = new BetterSqliteStorage(
  new Database("app.db")
);

const sync = new SyncClient({
  clientId: deviceId,
  storage,
  transport: new HttpTransport(
    "https://api.example.com",
    { Authorization: `Bearer ${token}` }
  ),
});
```

The application can now perform local operations independently of network availability.

```ts
// Create or update a record
await sync.write("tasks", "t1", {
  title: "Buy groceries",
  done: false,
});

// Delete a record
await sync.remove("tasks", "t1");

// Synchronize pending changes
await sync.sync();

// Read directly from local storage
const task = await storage.getRow("tasks", "t1");
```

The synchronization process can be triggered when the application starts, when connectivity is restored or through a periodic background task.

### Expo / React Native

On the device, use the Expo SQLite adapter. React Native has no `crypto.randomUUID()`, so pass an id generator such as `expo-crypto`:

```ts
import * as SQLite from "expo-sqlite";
import * as Crypto from "expo-crypto";
import { ExpoSqliteStorage, HttpTransport, SyncClient } from "@synclinejs/client";

const db = await SQLite.openDatabaseAsync("app.db");
const storage = await ExpoSqliteStorage.open(db);

const sync = new SyncClient({
  clientId: deviceId,
  storage,
  transport: new HttpTransport("https://api.example.com"),
  generateId: () => Crypto.randomUUID(),
});
```

## Current limitations

The initial release focuses on establishing the synchronization engine and its consistency guarantees.

Some features are intentionally left for future versions:

- **Generic storage model:** records are currently stored in a shared `sync_rows` table, with their values represented as JSON. Support for mapping synchronized records to strongly typed database tables is planned for v0.2.
- **Deletion reconciliation:** once a record is deleted, its deleted state is propagated to all clients. However, its remaining historical field values are not fully reconciled.
- **Expo transactions are not exclusive:** in `expo-sqlite`, a `write()` that runs while `sync()` is applying a pull page shares that transaction. Avoid writing during a sync, or serialize the calls in the app. A built-in queue is planned.
- **Authentication:** Syncline does not provide built-in authentication. Applications must configure their own authentication middleware before the synchronization router.

## Packages

Syncline is organized into three independent packages:

| Package | Responsibility |
|---|---|
| `@synclinejs/core` | Hybrid Logical Clock, field-level conflict resolution and synchronization protocol types. Zero external dependencies. |
| `@synclinejs/client` | Local outbox, push/pull synchronization, retry strategy and SQLite storage adapters. |
| `@synclinejs/server` | Express synchronization endpoints, TypeORM integration and MySQL persistence. |

## Design decisions

Architecture and implementation decisions are documented in the project's Architecture Decision Records (ADRs).

- [001. Field-level merge with HLC and delete-wins](docs/adr/001-merge-por-campo-com-hlc.md)
- [002. Idempotent push with `opId`](docs/adr/002-push-idempotente-com-opid.md)
- [003. Incremental pull with a global sequence (`_seq`)](docs/adr/003-pull-incremental-com-seq.md)
- [004. Generic `sync_rows` table in v0.1](docs/adr/004-tabela-generica-na-v01.md)

The ADRs are written in Portuguese.

## Development

Clone the repository and install the dependencies:

```bash
pnpm install
```

Run the unit tests:

```bash
pnpm test
```

Configure the MySQL connection:

```bash
cp .env.example .env
```

Alternatively, start the development database using Docker Compose:

```bash
docker compose up -d
```

The Compose database listens on port `3307` with the password `root`. If you use it, set `DB_PORT=3307` and `DB_PASSWORD=root` in your `.env`.

Run the server tests:

```bash
pnpm test:server
```

Run the end-to-end test suite:

```bash
pnpm test:e2e
```

The E2E suite requires a running MySQL instance and validates synchronization between two independent clients.

## Roadmap

- [x] v0.1 — Core synchronization engine
- [x] v0.1 — Express server and TypeORM integration
- [x] v0.1 — Client-side synchronization engine
- [x] v0.1 — Unit and end-to-end test coverage
- [x] v0.1 — Expo SQLite adapter
- [x] v0.1 — npm publication
- [ ] v0.2 — Typed database tables
- [ ] v0.2 — Custom conflict resolution hooks
- [ ] v0.2 — React hooks
- [ ] v0.2 — Example application

## License

MIT
