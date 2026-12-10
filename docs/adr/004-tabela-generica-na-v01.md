# 004. Tabela genérica `sync_rows` com valores em JSON na v0.1

- Status: aceito
- Data: 10/12/2026

## Context

A biblioteca precisa sincronizar tabelas que ela não conhece (`tasks`, `clientes`, `pedidos`...). Mapear cada tabela do app para colunas reais exige gerar schema, lidar com tipos e migrações, tanto no MySQL quanto no SQLite do celular. Isso é muito trabalho antes de provar que o algoritmo de sync funciona.

## Decision

Na v0.1, todas as linhas sincronizadas ficam numa única tabela genérica, nos dois lados: `sync_rows(table_name, id, values_json, clocks_json, deleted, _seq)`, com chave primária composta `(table_name, id)`. Os valores e os relógios de cada campo são guardados em JSON. O servidor aceita só as tabelas listadas na opção `tables` do router.

## Alternatives considered

- Tabelas reais com colunas tipadas desde o início: melhor para consultas e para o app, mas exige gerador de schema e migrações em dois bancos diferentes.
- Usar as entidades TypeORM do próprio app: acopla a biblioteca ao modelo de cada projeto e não resolve o lado do SQLite.

## Consequences

- Qualquer tabela pode ser sincronizada sem migração nova, o que deixou o foco da v0.1 no algoritmo e nos testes de convergência.
- O app lê pelos métodos do storage (`getRow`) e não por SQL nas próprias tabelas. Filtros e joins no SQLite ficam limitados.
- Não há validação de tipo dos campos no servidor.
- O mapeamento para tabelas tipadas está no roadmap da v0.2, e vai substituir esta decisão.
