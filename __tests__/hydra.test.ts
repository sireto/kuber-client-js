import { readFileSync } from "fs";
import * as path from "path";
import { Value } from "libcardano";
import { SimpleCip30Wallet } from "libcardano-wallet";
import type { TxSignResult } from "libcardano-wallet";
import { KuberHydraApiProvider } from "../src/service/KuberHydraApiProvider";
import { CommonProtocolParameters } from "libcardano-wallet/utils/types";
import { UTxO } from "libcardano/serialization";
import { randomBytes } from "crypto";
import { describe, beforeAll, expect, test } from "vitest";
import { HydraTestCluster } from "../src/cluster/HydraTestCluster";

// These tests need a running devnet: kuber-hydra/devnet of dQuadrant/kuber, started with
//   CARDANO_NODE_VERSION=11.2.4 HYDRA_VERSION=2.5.0 ./reset-cluster.sh
// HYDRA_TESTS=1 runs those that fit the current state of the head, `yarn test:all` goes through all states.
const run_test=process.env.HYDRA_TESTS?.toLocaleLowerCase() 
const shouldRunHydraTests = run_test == "true" || run_test == "1" || run_test == "yes" || run_test == "y";
const dockerHost = process.env.docker_host ?? process.env.DOCKER_HOST ?? "localhost";
const hydraPort = Number(process.env.HYDRA_PORT ?? process.env.hydra_port ?? 8082);

if (!shouldRunHydraTests) {
  describe.skip("KuberHydraApiProvider Operations", () => {});
} else {
  describe("KuberHydraApiProvider Operations", async () => {
    // Scan devnet folder to configure all 3 participants (alice, bob, carol)
    const devnetPath = process.env.DEVNET_PATH ?? path.join(__dirname, '../../kuber-hydra/devnet');
    const participantConfigs = HydraTestCluster.scanDevnetFolder(devnetPath, dockerHost, hydraPort);
    const credentialsPath = path.join(devnetPath, 'credentials');
    const hydraCluster = new HydraTestCluster({ participants: participantConfigs });
    const participant1 = hydraCluster.getParticipant(0)!;


  let hydra: KuberHydraApiProvider;
  let cip30Wallet: SimpleCip30Wallet;
  let walletAddress: string = ""; // Initialize with an empty string
  let nodeAddr = "";
  let head = await participant1.getKuberHydraApiProvider().queryHead();
  const startHead=head


  function runTestWhen(
    condition: boolean,
    description: string,
    testFn: () => Promise<void> | void,
    options?: { timeout?: number },
  ) {
    const testName = `When head is ${head.tag} then should ${description}`;
    const skippedTestName = `When head is ${head.tag} then should skip ${description}`;

    if (!condition) {
      test.skip(skippedTestName, testFn, options?.timeout);
    } else {
      test(testName, testFn, options?.timeout);
    }
  }

  function runTest(
    description: string,
    testFn: () => Promise<void> | void,
    options?: { timeout?: number },
  ) {
    runTestWhen(true, description, testFn, options);
  }

  beforeAll(async () => {
    hydra = participant1.getKuberHydraApiProvider();
    cip30Wallet = await participant1.getCip30Wallet();
    walletAddress = (await cip30Wallet.getChangeAddress()).toBech32();
    participant1.getNodeKey()
    // Load node address for participant1 (alice) from devnet credentials folder
    nodeAddr = readFileSync(path.join(credentialsPath, 'alice.addr')).toString("utf-8").trim();
    head = await hydra.queryHead();

  }, 20000);

  // Closing a head, opening the next one and waiting for the deposits takes minutes.
  afterEach(() => hydraCluster.resetCluster(startHead.tag), 1200000);

  runTest("query head state", () => {
    expect(head.tag).toBeTruthy();
    console.log("Initial Head state is", head.tag);
  });

  runTest("query Protocol Parameters", async () => {
    const protocolParams: CommonProtocolParameters = await hydra.queryProtocolParameters();
    expect(protocolParams).to.exist;
    expect(protocolParams.txFeeFixed).to.exist;
  });

  runTest("query UTxO by Address", async () => {
    console.log('Wallet Address : "' + walletAddress + '"');
    const utxosByAddress: UTxO[] = await hydra.queryUTxOByAddress(walletAddress);
    expect(utxosByAddress).to.be.an("array");
  });

  runTest("query UTxO by TxIn", async () => {
    const utxosByTxIn = await hydra.queryUTxOByTxIn(randomBytes(32).toString("hex") + "#0");
    expect(utxosByTxIn).to.be.an("array");
  });

  runTest("query commits", async () => {
    const response = await hydra.queryCommits();
    console.log("Query Commits:", response);
    expect(response).to.be.an("array");
  });

  runTestWhen(head.tag === "Initial","Abort Head", async () => {
    const abortResult = await hydra.abort(true);
    console.log("AbortResult", abortResult);
    await hydra.waitForHeadState("Idle", 180000, true);
  }, {timeout:200000});


  // Before the commit test, which needs funds on layer 1.
  runTestWhen(["Open"].includes(head.tag), "Decommit UTxOs", async () => {
    const utxos = await hydra.queryUTxOByAddress(walletAddress);
    const l1Utxos = await hydra.l1Api.queryUTxOByAddress(walletAddress);
    console.log("Address utxos",Array.from(utxos.keys()))
    // Filter the commits of current wallet


    if (utxos.length === 0) {
      console.warn("No UTxOs found for the given wallet address.");
      return;
    }
    const utxoToDecommit = utxos[0].txIn.txHash.toString('hex')+"#"+utxos[0].txIn.index

    console.log("Decommiting utxo:",utxoToDecommit)

    // Query decommit transaction
    const decommitTx = await hydra.createDecommitTx(utxoToDecommit);
    console.log("Decommit Tx (un-signed):", decommitTx);

    // Sign the decommit transaction
    const signResult: TxSignResult = await cip30Wallet.signTx(decommitTx.cborHex);
    console.log("Signed Decommit Tx:", signResult.transaction.toBytes().toString("hex"));

    // Submit the signed decommit transaction
    const decommitResult = await hydra.decommit(signResult.transaction.toBytes().toString("hex"), false);

    console.log("Decommit Result:", decommitResult);
    await hydra.waitForUtxoConsumption(utxos[0].txIn)
    await vi.waitFor(async () => {
      expect((await hydra.l1Api.queryUTxOByAddress(walletAddress)).length).toBeGreaterThan(l1Utxos.length)
    }, { timeout: 180000, interval: 4000 })
  }, { timeout: 300000 });

    runTestWhen(head.tag === "Initial" || head.tag === "Open","Commit UTxOs",async () => {
      if (nodeAddr) {
        const nodeUtxos = await hydra.l1Api.queryUTxOByAddress(nodeAddr);
        console.log(
          "Node address",
          nodeAddr,
          "value=",
          nodeUtxos.map((x) => x.txOut.value).reduce((a, b) => a.add(b), new Value(0n)),
        );
        if (nodeUtxos.length < 1) {
          throw new Error(`not enough balance on node Address ${nodeAddr} in l1Chain`);
        }
      }
      // if Initial is not the state of head it should be skipped.
      const l1Utxos = await hydra.l1Api.queryUTxOByAddress(walletAddress);
      if (l1Utxos.length === 0) {
        throw new Error(`not enough balance on ${walletAddress} in l1Chain`);
      }

      const selectedUtxos = l1Utxos.filter((x: UTxO) => x.txOut.value.greaterThan(Value.fromString("4A")));
      if (selectedUtxos.length === 0) {
        throw new Error(`not enough balance on ${walletAddress} in l1Chain`);
      }

      const txIn = selectedUtxos[0].txIn;
      const utxo = `${txIn.txHash.toString("hex")}#${txIn.index}`;
      console.log("Committing", utxo)
      const commitResult = await hydra.commit({ utxos: [utxo] });
      console.log("Tx Being commited", commitResult);
      const signResult: TxSignResult = await cip30Wallet.signTx(commitResult.cborHex);
      console.log("Signed Tx", signResult.transaction.toBytes().toString("hex"));
      await hydra.l1Api.submitTx(signResult.transaction.toBytes().toString("hex"));

      console.log("Submitted Commit transaction :" + commitResult.hash);
      console.log("Waiting up to  360 secs for confirmation ...");
      
      await hydra.l1Api.waitForUtxoConsumption(selectedUtxos[0].txIn, 360000);
      // An Initial head opens only after the commits of the other parties.
      if (head.tag === "Open") {
        await hydra.waitForCommit([utxo], 600000, true);
      }
    },
    { timeout: 1000000 },
  );

    runTestWhen(head.tag === "Open", "build and submit transaction", async () => {
    const transaction = {
      outputs: [
        { address: walletAddress, value: "3A" },
        { address: walletAddress, value: "3A" }
      ],
      changeAddress: walletAddress,
    };
    const submitResult=await hydra.buildAndSubmitWithWallet(cip30Wallet, transaction);
    const utxo = await hydra.queryUTxOByTxIn(submitResult.transaction.hash().toString("hex") + "#0");
    console.log("utxo : ",utxo)
    expect(utxo.length).toBeGreaterThan(0)
  
  });

  runTestWhen(
    head.tag === "Idle" || head.tag === "Finalized",
    "Initialize Head",
    async function () {
      const result = await hydra.initialize(true);
      expect(result).to.exist;
      console.log("Head initialization result", result);
      await hydra.waitForHeadState(["Initial", "Open"], 180000);
    },
    { timeout: 2000000 },
  );


  runTestWhen(head.tag == "Open", "Close Head", async () => {
    const doTest = async ()=>{
      head=await hydra.queryHead()
      if(head.tag == "Closed"){
        return
      }
      await hydra.close(true);
      await hydra.waitForHeadState("Closed", 180000, true);
    }
    try{
      await doTest()
    }catch(e){
      // retry in case of failure after 60 sec.
      await new Promise(resolve => setTimeout(resolve, 60000));
      await doTest()
    }
  }, { timeout: 460000 });

  runTestWhen(head.tag === "Closed", "Fanout Head", async () => {
    await hydraCluster.resetClusterToClosedState({fanoutReady:true}) // this can take 15-20 mins
    
    const fanoutResult = await hydra.fanout(true);
    console.log("Fanout Result", fanoutResult);
    await hydra.waitForHeadState(["Idle", "Finalized"], 180000, true);
  }, { timeout: 1200000 });

  });
}
