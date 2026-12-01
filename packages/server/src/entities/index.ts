import { SyncCounter } from "./sync-counter.js";
import { SyncProcessedOp } from "./sync-processed-op.js";
import { SyncRow } from "./sync-row.js";

export { SyncCounter, SyncProcessedOp, SyncRow };

/**
 * Every entity the sync router needs. Add it to your DataSource:
 * new DataSource({ ..., entities: [...yourEntities, ...syncEntities] })
 */
export const syncEntities = [SyncRow, SyncCounter, SyncProcessedOp];
