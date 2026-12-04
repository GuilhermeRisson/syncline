import { Column, Entity, Index, PrimaryColumn } from "typeorm";
import type { FieldClocks, RowValues } from "@synclinejs/core";

/** One synced row of any table: values, per-field HLCs and tombstone. */
@Entity("sync_rows")
export class SyncRow {
  @PrimaryColumn({ name: "table_name", type: "varchar", length: 64 })
  tableName!: string;

  @PrimaryColumn({ type: "char", length: 36 })
  id!: string;

  @Column({ name: "values", type: "json" })
  values!: RowValues;

  @Column({ name: "clocks", type: "json" })
  clocks!: FieldClocks;

  @Column({ type: "boolean", default: false })
  deleted!: boolean;

  @Index()
  @Column({ name: "_seq", type: "bigint" })
  seq!: string;
}