import {
  createHlc,
  mergeRow,
  parse,
  receive,
  serialize,
  tick,
  type Change,
  type Hlc,
  type Operation,
  type RejectedOperation,
} from "@synclinejs/core";
import { backoffDelay } from "./backoff.js";
import type { Storage } from "./storage/types.js";
import type { Transport } from "./transport.js";


const PUSH_BATCH = 100;
const PULL_BATCH = 500;

export interface SyncClientOptions {
  clientId: string;
  storage: Storage;
  transport: Transport;
  now?: () => number;
  backoff?: { baseMs: number; maxMs: number };
  onRejected?: (rejected: RejectedOperation[]) => void;
  generateId?: () => string;
}

export class SyncClient {
  private readonly now: () => number;
  private failures = 0;

  constructor(private readonly opts: SyncClientOptions) {
    this.now = opts.now ?? Date.now;
  }

  async write(table: string, id: string, patch: Record<string, unknown>): Promise<void> {
    await this.applyLocal(table, id, patch, false);
  }

  async remove(table: string, id: string): Promise<void> {
    await this.applyLocal(table, id, {}, true);
  }

  async sync(): Promise<void> {
    const online = await this.push();
    if (!online) return;
    await this.pull();
  }

  private async applyLocal(
    table: string,
    id: string,
    patch: Record<string, unknown>,
    isDelete: boolean,
  ): Promise<void> {
    const { storage } = this.opts;

    await storage.transaction(async () => {
      
      const clock = tick(await this.loadClock(), this.now());
      await this.saveClock(clock);

      const hlc = serialize(clock);
      const op: Operation = {
        opId: this.opts.generateId?.() ?? crypto.randomUUID(),
        table,
        rowId: id,
        patch,
        clocks: Object.fromEntries(Object.keys(patch).map((campo) => [campo, hlc])),
        ...(isDelete ? { delete: true } : {}),
      };

      const current = await storage.getRow(table, id);
      await storage.putRow(table, mergeRow(current, op));
      await storage.enqueue(op);
    });
  }

  
  private async push(): Promise<boolean> {
    const { storage, transport, clientId } = this.opts;

    while (true) {
      const now = this.now();
      const ops = await storage.pendingOps(PUSH_BATCH, now);
      if (ops.length === 0) return true;

      let res;
      try {
        res = await transport.push({ clientId, ops });
      } catch {
        const delay = backoffDelay(this.failures, this.opts.backoff ?? { baseMs: 1000, maxMs: 5 * 60_000 });
        this.failures++;
        await storage.scheduleRetry(
          ops.map((op) => op.opId),
          now + delay,
        );
        return false;
      }

      this.failures = 0;

      if (res.rejected.length > 0) {
        (this.opts.onRejected ?? ((r) => console.warn("[syncline] ops rejected", r)))(res.rejected);
      }
      await storage.ack([...res.acks, ...res.rejected.map((r) => r.opId)]);

      await this.observe({ wallTime: res.serverTime, counter: 0, nodeId: "server" });

      if (ops.length < PUSH_BATCH) return true;
    }
  }

  private async pull(): Promise<void> {
    const { storage, transport } = this.opts;
    let cursor = Number((await storage.getMeta("cursor")) ?? "0");

    while (true) {
      let res;
      try {
        res = await transport.pull(cursor, PULL_BATCH);
      } catch {
        return;
      }

      await storage.transaction(async () => {
        let latest: Hlc | undefined;

        for (const change of res.changes) {
          const local = await storage.getRow(change.table, change.row.id);
          await storage.putRow(change.table, mergeRow(local, toOperation(change)));

          for (const hlc of Object.values(change.row.clocks)) {
            const remote = parse(hlc);
            if (!latest || remote.wallTime > latest.wallTime ||
                (remote.wallTime === latest.wallTime && remote.counter > latest.counter)) {
              latest = remote;
            }
          }
        }

        if (latest) await this.observe(latest);
        await storage.setMeta("cursor", String(res.nextCursor));
      });

      cursor = res.nextCursor;
      if (!res.hasMore) return;
    }
  }


  private async loadClock(): Promise<Hlc> {
    const saved = await this.opts.storage.getMeta("hlc");
    return saved ? parse(saved) : createHlc(this.opts.clientId, 0);
  }

  private async saveClock(clock: Hlc): Promise<void> {
    await this.opts.storage.setMeta("hlc", serialize(clock));
  }

  private async observe(remote: Hlc): Promise<void> {
    await this.saveClock(receive(await this.loadClock(), remote, this.now()));
  }
}

function toOperation(change: Change): Operation {
  return {
    opId: `pull:${change.table}:${change.row.id}`,
    table: change.table,
    rowId: change.row.id,
    patch: change.row.values,
    clocks: change.row.clocks,
    ...(change.row.deleted ? { delete: true } : {}),
  };
}
