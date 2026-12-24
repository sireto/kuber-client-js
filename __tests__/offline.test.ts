// These tests need no devnet: they talk to a small server on this machine.
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import * as path from "path";
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HydraTestCluster } from "../src/cluster/HydraTestCluster";
import { KuberHydraApiProvider } from "../src/service/KuberHydraApiProvider";
import { HydraHeadState } from "../src/utils/hydraTypes";
import { FakeHydra } from "./fakeHydra";

// The client polls every few seconds. This clock jumps ahead instead of waiting.
beforeEach(() => {
  let now = Date.now();
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
    now += ms;
    return realSetTimeout(run, 0);
  }) as typeof setTimeout);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("retries", () => {
  const retry = { maxRetries: 2, delayInMS: 500 };

  test.each([
    ["not enough funds", 500, { message: "Missing Balance :[(AdaAssetId,6900000000)]", type: "InsufficientInput" }, 1],
    ["an unknown input", 500, { message: "Input Utxo missing in utxo map : 00#0", type: "LibraryError" }, 1],
    ["Kuber without its Cardano node", 500, { message: "QueryUtxo: EOF", type: "ConnectionError" }, 3],
    ["a failed Hydra command", 500, { tag: "CommandFailed" }, 3],
    ["bad gateway", 502, "<html>", 3],
    ["service unavailable", 503, "<html>", 3],
    ["gateway timeout", 504, "<html>", 3],
    ["a closed connection", 0, "", 3],
  ])("%s: status %i", async (_, status, body, expectedRequests) => {
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      if (status) res.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
      else req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const hydra = new KuberHydraApiProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, retry);

    await expect(hydra.buildTx({})).rejects.toMatchObject({ name: "APIError", status: status || 500 });
    expect(requests).toBe(expectedRequests);
    server.close();
  });

  test.each([
    ["ERR_NETWORK", 3], // no answer, in a browser
    ["ETIMEDOUT", 3], // no connection
    ["ECONNABORTED", 1], // our own timeout: the server may still carry out the request
  ])("%s", async (code, expectedRequests) => {
    const adapter = vi.fn(async (config) => {
      throw new AxiosError("", code, config, {});
    });
    const hydra = new KuberHydraApiProvider("http://kuber", retry);
    hydra.axios.defaults.adapter = adapter;

    await expect(hydra.buildTx({})).rejects.toThrow("Error making Request");
    expect(adapter).toHaveBeenCalledTimes(expectedRequests);
  });
});

describe.each([1, 2] as const)("Hydra %i", (version) => {
  let fake: FakeHydra;
  let hydra: KuberHydraApiProvider;
  let cluster: HydraTestCluster;
  let keys: string;

  beforeEach(async () => {
    fake = await new FakeHydra(version, 3).start();
    keys = mkdtempSync(path.join(tmpdir(), "kuber-client-"));
    cluster = new HydraTestCluster();
    for (const name of ["alice", "bob", "carol"]) {
      const file = path.join(keys, `${name}.sk`);
      const cborHex = "5820" + randomBytes(32).toString("hex");
      writeFileSync(file, JSON.stringify({ type: "PaymentSigningKeyShelley_ed25519", description: "", cborHex }));
      cluster.addParticipantConfig(fake.url, file, file);
    }
    for (const participant of cluster.getAllParticipants()) {
      const address = (await (await participant.getCip30Wallet()).getChangeAddress()).toBech32();
      fake.l1[`${randomBytes(32).toString("hex")}#1`] = { address, value: { lovelace: 100_000_000 } };
    }
    hydra = cluster.getParticipant(0)!.getKuberHydraApiProvider();
  });
  afterEach(() => {
    fake.stop();
    rmSync(keys, { recursive: true });
  });

  // Hydra 2 opens the head directly and ends in Finalized.
  const reached = (state: HydraHeadState) =>
    version === 1 ? state : ({ Initial: "Open", Idle: "Finalized" }[state as string] ?? state);

  test("an open head has the funds of all parties", async () => {
    await cluster.resetCluster("Open");

    expect(fake.tag).toBe("Open");
    expect(Object.keys(fake.head)).toHaveLength(3);
    expect(await cluster.checkAllParticipantsHaveFunds()).toBe(true);
  });

  test.runIf(version === 1)("a party that has committed already does not commit again", async () => {
    await cluster.resetCluster("Initial");
    const { cborHex } = await hydra.commit({ utxos: [Object.keys(fake.l1)[0]] });
    await hydra.l1Api.submitTx(cborHex);

    await cluster.resetCluster("Open");
    expect(Object.keys(fake.head)).toHaveLength(3);
  });

  test("the cluster goes from every state to every other", async () => {
    const states = ["Open", "Closed", "Open", "Initial", "Closed", "Initial", "Open", "Idle", "Closed", "Idle", "Initial", "Idle"];
    for (const state of states as HydraHeadState[]) {
      await cluster.resetCluster(state);
      expect(fake.tag).toBe(reached(state));
    }
    expect(Object.keys(fake.l1)).toHaveLength(3);
  });

  test.each([[["readyToFanoutSent"]], [["contestationDeadline"]], [["readyToFanoutSent", "contestationDeadline"]]])(
    "a closed head without %j",
    async (missingFields) => {
      fake.missingFields = missingFields;
      await cluster.resetClusterToClosedState({ fanoutReady: true });
      expect(fake.tag).toBe("Closed");

      await cluster.resetCluster("Idle");
      expect(fake.tag).toBe(reached("Idle"));
    },
  );

  test("a fan-out that is still running", async () => {
    fake.tag = "FanoutProgress";
    fake.after(30, () => fake.fanout());

    await cluster.resetCluster("Open");
    expect(fake.tag).toBe("Open");
  });

  test("waitForHeadState takes one state or several", async () => {
    await expect(hydra.waitForHeadState("Idle")).resolves.toBe(0);
    fake.after(10, () => fake.fanout());
    fake.tag = "Closed";
    await expect(hydra.waitForHeadState(["Idle", "Finalized"])).resolves.toBe(12_000);
    await expect(hydra.waitForHeadState("Open")).rejects.toThrow(
      `Timeout: Head state did not reach "Open" within 80 seconds, current state is ${reached("Idle")}.`,
    );
    await expect(hydra.waitForHeadState(["Initial", "Open"], 1000)).rejects.toThrow('did not reach "Initial" or "Open" within 1');
  });

  test("waitForCommit waits until the head has the UTxOs", async () => {
    const [first, second, missing] = Object.keys(fake.l1);
    fake.tag = "Open";
    fake.after(20, () => { fake.head[first] = fake.l1[first]; });
    fake.after(90, () => { fake.head[second] = fake.l1[second]; });

    await expect(hydra.waitForCommit([first, second])).resolves.toBe(92_000);
    await expect(hydra.waitForCommit([first, missing], 60_000)).rejects.toThrow(`Not in the head within 60 seconds: ${missing}.`);
  });
});
