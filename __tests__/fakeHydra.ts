import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { cborBackend } from "cbor-rpc";
import { HydraHeadState } from "../src/utils/hydraTypes";

type Utxos = Record<string, { address: string; value: { lovelace: number } }>;
type Answer = [status: number, body: unknown];

// The texts of Kuber 4.3.0.
const MESSAGES: Partial<Record<HydraHeadState, string>> = {
  Idle: "Head is Idle",
  Initial: "Initialized and Waiting For Commitments",
  Open: "Open and Ready for Transactions",
  Closed: "Head is Closed",
  FanoutProgress: "Fanout in Progress",
  Finalized: "Head is Finalized",
};

/** A Kuber-Hydra server with a head and a layer 1 in memory. It goes through the states of Hydra 1 or of Hydra 2. */
export class FakeHydra {
  url = "";
  tag: HydraHeadState = "Idle";
  l1: Utxos = {};
  head: Utxos = {};
  /** Fields that the head does not report. */
  missingFields: string[] = [];

  private committed: Utxos = {};
  private deadline = 0;
  private pending: { at: number; run: () => void }[] = [];
  private server: Server;

  constructor(private version: 1 | 2, private parties: number) {}

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      this.pending = this.pending.filter(({ at, run }) => at > Date.now() || void run());
      const [status, answer] = this.answer(req.method, new URL(req.url, this.url), body && JSON.parse(body));
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop() {
    this.server.close();
    this.server.closeAllConnections();
  }

  after(seconds: number, run: () => void) {
    this.pending.push({ at: Date.now() + seconds * 1000, run });
  }

  private answer(method: string, { pathname, searchParams }: URL, body: any): Answer {
    const address = searchParams.get("address");
    const txin = searchParams.get("txin");
    const matching = (utxos: Utxos) =>
      Object.entries(utxos).filter(([id, utxo]) => (!address || utxo.address === address) && (!txin || id === txin));

    switch (`${method} ${pathname}`) {
      case "GET /api/v3/utxo":
        return [200, matching(this.l1).map(([id, utxo]) => ({ txin: id, ...utxo }))];
      case "GET /hydra/query/utxo":
        return [200, Object.fromEntries(matching(this.head))];
      case "GET /hydra/query/state":
        return [200, { message: MESSAGES[this.tag], state: this.tag }];
      case "GET /hydra/query/head":
        return [200, { contents: this.contents(), tag: this.tag }];

      case "POST /hydra/init":
        if (this.tag === "Initial" || this.tag === "Open") {
          return [409, { message: "Head already initialized", state: this.tag }];
        }
        this.tag = this.version === 1 ? "Initial" : "Open";
        return this.event(this.version === 1 ? "HeadIsInitializing" : "HeadIsOpen");
      case "POST /hydra/abort":
        if (this.tag !== "Initial") return this.event("CommandFailed", 500);
        this.tag = "Idle";
        Object.assign(this.l1, this.committed);
        this.committed = {};
        return this.event("HeadIsAborted");
      case "POST /hydra/commit": {
        const inputs = body.utxos.map((utxo: string) => [Buffer.from(utxo.split("#")[0], "hex"), Number(utxo.split("#")[1])]);
        const tx = [new Map<number, unknown>([[0, inputs], [1, []], [2, 0]]), new Map(), true, null];
        return [200, { cborHex: Buffer.from(cborBackend.encode(tx)).toString("hex"), type: "Tx ConwayEra" }];
      }
      case "POST /api/v1/tx/submit":
        this.takeCommit(body.tx.cborHex);
        return [200, body.tx];
      case "POST /hydra/close":
        if (this.tag !== "Open") return this.event("CommandFailed", 500);
        this.tag = "Closed";
        this.deadline = Date.now() + 20_000;
        return this.event("HeadIsClosed");
      case "POST /hydra/fanout":
        if (this.tag !== "Closed" || Date.now() < this.deadline) return this.event("PostTxOnChainFailed", 400);
        this.fanout();
        return this.event("HeadIsFinalized");
    }
    return [404, `not faked: ${method} ${pathname}`];
  }

  private event(tag: string, status = 200): Answer {
    return [status, { headId: "012d575eaba7392ab6716af98e3a1470046a137658b6f158b361f60e", seq: 65, tag, timestamp: "2026-12-24T05:46:44.616202865Z" }];
  }

  private contents() {
    const chainState = { recordedAt: null, spendableUTxO: {} };
    if (this.tag === "Idle") return { chainState };
    const contents: Record<string, unknown> = { chainState, parameters: { contestationPeriod: 10, parties: [] } };
    if (this.tag === "Initial") contents.committed = { party: this.committed };
    if (this.tag === "Closed") {
      contents.contestationDeadline = new Date(this.deadline).toISOString();
      contents.readyToFanoutSent = Date.now() > this.deadline;
    }
    this.missingFields.forEach((field) => delete contents[field]);
    return contents;
  }

  // An Initial head opens soon after the commits of all parties. An open head takes a commit in after the deposit period.
  private takeCommit(cborHex: string) {
    const inputs: [Buffer, number][] = cborBackend.decode(Buffer.from(cborHex, "hex"))[0].get(0);
    for (const [hash, index] of inputs) {
      const id = `${hash.toString("hex")}#${index}`;
      const utxo = this.l1[id];
      delete this.l1[id];
      if (this.tag === "Open") this.after(60, () => (this.head[id] = utxo));
      else this.committed[id] = utxo;
    }
    if (this.tag === "Initial" && Object.keys(this.committed).length === this.parties) {
      this.after(10, () => {
        this.tag = "Open";
        this.head = this.committed;
        this.committed = {};
      });
    }
  }

  fanout() {
    this.tag = this.version === 1 ? "Idle" : "Finalized";
    Object.assign(this.l1, this.head);
    this.head = {};
  }
}
