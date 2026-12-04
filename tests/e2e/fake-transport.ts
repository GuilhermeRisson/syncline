import type { PullResponse, PushRequest, PushResponse } from "@synclinejs/core";
import type { Transport } from "@synclinejs/client";

/*
 * Um Transport que finge ser a rede. Repassa as chamadas para o Transport de
 * verdade (ligado ao servidor de teste) e tem dois "interruptores":
 *
 *   rede.offline = true;               // sem internet: push/pull lançam erro
 *   rede.loseNextPushResponse = true;  // o push CHEGA no servidor, mas a
 *                                      // resposta se perde no caminho
 */
export class FakeTransport implements Transport {
  offline = false;
  loseNextPushResponse = false;
  /** Quantas vezes o cliente tentou fazer push (inclusive as que falharam). */
  pushCalls = 0;

  constructor(private readonly inner: Transport) {}

  async push(req: PushRequest): Promise<PushResponse> {
    this.pushCalls++;
    if (this.offline) throw new Error("offline");

    const res = await this.inner.push(req);

    if (this.loseNextPushResponse) {
      this.loseNextPushResponse = false;
      throw new Error("response lost");
    }
    return res;
  }

  async pull(since: number, limit: number): Promise<PullResponse> {
    if (this.offline) throw new Error("offline");
    return this.inner.pull(since, limit);
  }
}
