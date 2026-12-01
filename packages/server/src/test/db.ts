import "reflect-metadata";
import { existsSync } from "node:fs";
import { DataSource } from "typeorm";
import { syncEntities } from "../entities/index.js";

/*
 * Banco de teste. Este arquivo já está pronto, não precisa mexer.
 *
 * Ele lê o .env da raiz do repo (copie o .env.example para .env e ajuste).
 * A cada execução da suíte ele APAGA e recria as tabelas do banco DB_NAME,
 * então use um banco só para testes (o padrão é syncline_test).
 */

const envFile = new URL("../../../../.env", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

export async function createTestDataSource(): Promise<DataSource> {
  const dataSource = new DataSource({
    type: "mysql",
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 3306),
    username: process.env.DB_USER ?? "root",
    password: process.env.DB_PASSWORD ?? "",
    database: process.env.DB_NAME ?? "syncline_test",
    entities: syncEntities,
    synchronize: true,
    dropSchema: true,
  });

  try {
    await dataSource.initialize();
  } catch (error) {
    throw new Error(
      `Falha ao iniciar o banco de teste: ${String(error)}\n\n` +
        "Se for erro de conexão: o MySQL está rodando? O .env está certo? " +
        `(host ${process.env.DB_HOST}, porta ${process.env.DB_PORT}, banco ${process.env.DB_NAME})`,
    );
  }

  await seedCounter(dataSource);
  return dataSource;
}

/** Zera as tabelas entre um teste e outro. */
export async function resetTables(dataSource: DataSource): Promise<void> {
  for (const entity of dataSource.entityMetadatas) {
    await dataSource.query(`DELETE FROM \`${entity.tableName}\``);
  }
  await seedCounter(dataSource);
}

/** O sync_counter precisa de exatamente uma linha (id 1) começando em 0. */
async function seedCounter(dataSource: DataSource): Promise<void> {
  await dataSource.query("INSERT IGNORE INTO sync_counter (id, value) VALUES (1, 0)");
}
