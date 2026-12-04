import { Router } from "express";
import { MoreThan, type DataSource, type EntityManager } from "typeorm";
import {
  mergeRow,
  parse,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type RejectedOperation,
  type SyncedRow,
} from "@synclinejs/core";
import { SyncProcessedOp } from "./entities/sync-processed-op.js";
import { SyncRow } from "./entities/sync-row.js";

export interface SyncRouterOptions {
  dataSource: DataSource;
  tables: string[];
  maxClockDriftMs?: number;
  authenticate?: (req: unknown) => Promise<string>;
}

function toSyncedRow(row: SyncRow): SyncedRow {
  return {
    id: row.id,
    values: row.values,
    clocks: row.clocks,
    deleted: row.deleted,
  };
}

/** Takes the next _seq from the single-row counter (locks it until commit). */
async function nextSeq(manager: EntityManager): Promise<string> {
  const result = await manager.query(
    "UPDATE sync_counter SET value = LAST_INSERT_ID(value + 1) WHERE id = 1",
  );
  return String(result.insertId);
}

export function createSyncRouter(opts: SyncRouterOptions): Router {
  const router = Router();

  router.post("/sync/push", async (req, res) => {
    const { clientId, ops } = req.body as PushRequest;

    const acks: string[] = [];
    const rejected: RejectedOperation[] = [];
    const maxDrift = opts.maxClockDriftMs ?? 5 * 60 * 1000;
    const limit = Date.now() + maxDrift;

    await opts.dataSource.transaction(async (manager) => {
      for (const op of ops) {
        if (!opts.tables.includes(op.table)) {
          rejected.push({ opId: op.opId, reason: "unknown_table" });
          continue;
        }

        const tooFarAhead = Object.values(op.clocks).some((hlc) => parse(hlc).wallTime > limit);
        if (tooFarAhead) {
          rejected.push({ opId: op.opId, reason: "clock_too_far_ahead" });
          continue;
        }

        const alreadyProcessed = await manager.findOneBy(SyncProcessedOp, { opId: op.opId });
        if (alreadyProcessed) {
          acks.push(op.opId);
          continue;
        }

        const current = await manager.findOneBy(SyncRow, { tableName: op.table, id: op.rowId });
        const merged = mergeRow(current ? toSyncedRow(current) : undefined, op);
        const seq = await nextSeq(manager);

        await manager.save(SyncRow, {
          tableName: op.table,
          id: merged.id,
          values: merged.values,
          clocks: merged.clocks,
          deleted: merged.deleted,
          seq,
        });
        await manager.save(SyncProcessedOp, { opId: op.opId, clientId });
        acks.push(op.opId);
      }
    });

    const body: PushResponse = { acks, rejected, serverTime: Date.now() };
    res.json(body);
  });

  router.get("/sync/pull", async (req, res) => {
    const since = Number(req.query.since ?? 0);
    const limit = Number(req.query.limit ?? 500);

    const rows = await opts.dataSource.getRepository(SyncRow).find({
      where: { seq: MoreThan(String(since)) },
      order: { seq: "ASC" },
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const last = page.at(-1);
    const nextCursor = last ? Number(last.seq) : since;

    const body: PullResponse = {
      changes: page.map((row) => ({ table: row.tableName, row: toSyncedRow(row) })),
      nextCursor,
      hasMore,
    };
    res.json(body);
  });

  return router;
}
