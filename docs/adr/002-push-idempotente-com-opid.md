# 002. Push idempotente com `opId` e tabela de operações processadas

- Status: aceito
- Data: 10/12/2026

## Context

Em rede instável, o cliente não tem como saber se um push que falhou chegou ou não ao servidor. A requisição pode ter sido aplicada e só a resposta se perdeu. Se o cliente reenviar, o servidor não pode aplicar a mesma alteração duas vezes nem gerar um novo `_seq` para ela, senão os outros clientes baixariam a mesma mudança de novo.

## Decision

Toda operação nasce no cliente com um `opId` (UUID) e fica na outbox até o servidor confirmar. O servidor grava cada `opId` aplicado na tabela `sync_processed_ops`, na mesma transação em que grava a linha. Ao receber uma operação cujo `opId` já existe, o servidor só devolve o ack, sem reaplicar.

## Alternatives considered

- Confiar só no merge por HLC: reaplicar a mesma operação daria o mesmo resultado, mas a linha seria regravada com um `_seq` novo e todos os clientes a baixariam outra vez.
- Chave de idempotência por requisição (header `Idempotency-Key`): resolve o reenvio do lote inteiro, mas não o caso em que o cliente reenvia só parte das operações de um lote anterior.
- Entrega "exatamente uma vez" no transporte: não existe de forma confiável em HTTP sobre rede móvel.

## Consequences

- O cliente pode reenviar sem medo: o pior caso é uma consulta a mais no servidor.
- O cenário 5 da suíte e2e cobre isso: push aplicado, resposta perdida, reenvio, e o `_seq` da linha não muda.
- A tabela `sync_processed_ops` cresce para sempre. Uma limpeza de registros antigos (por exemplo, mais de 30 dias) fica para uma versão futura, junto com um limite de quanto tempo uma operação pode ficar na outbox.
