# 003. Pull incremental com sequência global (`_seq`)

- Status: aceito
- Data: 10/12/2026

## Context

Cada cliente precisa baixar só o que mudou desde o último sync. Usar o horário da alteração como cursor (`updated_at > ?`) perde dados: duas transações podem gravar com o mesmo milissegundo, ou uma transação mais lenta pode confirmar uma linha com horário anterior ao de outra que o cliente já baixou.

## Decision

Toda escrita no servidor recebe um número de uma sequência global e crescente, gerado dentro da mesma transação com `UPDATE sync_counter SET value = LAST_INSERT_ID(value + 1)`. O valor fica na coluna `_seq` (indexada) da linha. O cliente guarda o último `_seq` que recebeu como cursor e pede `GET /sync/pull?since=<cursor>&limit=<n>`. A resposta é paginada com o truque de buscar `limit + 1` linhas para saber se há mais (`hasMore`).

## Alternatives considered

- Cursor por timestamp (`updated_at`): sujeito a empates e a transações que confirmam fora de ordem.
- `AUTO_INCREMENT` de uma tabela de log de alterações: funciona, mas exige uma tabela extra que cresce a cada escrita, enquanto o `_seq` fica na própria linha.
- Baixar tudo a cada sync: simples, mas inviável quando a base cresce.

## Consequences

- O pull nunca perde nem repete alterações, e o cliente pode parar no meio e continuar de onde parou, porque o cursor é salvo a cada página.
- Cada escrita passa pela linha única de `sync_counter`, o que serializa as escritas no servidor. Para o volume esperado (apps de campo) isso não é problema, mas seria um gargalo com milhares de escritas por segundo.
- A tabela `sync_counter` precisa da linha inicial `(id 1, value 0)` antes do primeiro push.
- Se uma linha muda várias vezes entre dois pulls, o cliente recebe só o estado final, o que é o desejado.
