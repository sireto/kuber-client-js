Kuber-Client
=====================
Library for interacting with cardano wallet and blockchain via `kuber-server`. 

Kuber-Client Provides Unified  interfce that works on web browsers, Node.js applications, and even with `kuber-hydra` server.

With kuber-client, you can:
- Query utxos, prototol parameters, time-slot information
- Make Ada payments
- Mint/burn Cardano native tokens and NFTs
- Interact with Plutus contracts
- Add metadata to transactions
- Participate in cardano governance
- Interact with Hydra side-chain


### Add as a Dependency

```
$ npm install kuber-client
```

### Run API Services

`kuber-client` requires corresponding API services to connect to the Cardano network and Hydra heads.

*   **Kuber API Service:** For standard Cardano transactions, an instance of the [Kuber API service](https://github.com/dQuadrant/kuber) must be running. This service exposes the necessary endpoints for building and submitting transactions to the blockchain.

*   **KuberHydra API Service:** For Hydra-related operations, an instance of the [KuberHydra API service](https://github.com/dQuadrant/kuber/tree/master/kuber-hydra) is required. It provides hydra as well as Layer1 APIs.

## Kuber Transaction Builder reference
[Docs : kuberide.com](https://kuberide.com/kuber/docs/tx-builder-reference)


## Examples

1. [Client Browser Example](#client-browser-example)
2. [Backend CLI Example](#backend-cli-example)
3. [Hydra Example](#hydra-example)

### 1. [Client] Browser Example

This example demonstrates how to use `kuber-client` in a browser environment with a CIP-30 compliant wallet like Nami or Eternl.

```js
import {KuberApiProvider} from "kuber-client";
import {BrowserCardanoExtension} from "kuber-client/browser";

async function donate(amount) {
    const kuber = new KuberApiProvider('http://localhost:8081',"your-api-key");
    const providers = BrowserCardanoExtension.list();

    if (!providers) {
        alert('Wallet Not detected. Install a CIP-30 compatible wallet.');
        return;
    }

    let provider = providers[0];
    const wallet = await provider.enable();
    

    console.info("Using Browser Wallet", {
        name: provider.name,
        balance: (await wallet.getBalance()).multiAssetsUtf8()
    });

    return kuber.buildAndSignWithWallet(wallet,{
        outputs: [
            {
                address: "addr1v9f4au6ux739r5kttd4208qerumrsh6mrenvcvq82e0rpwca3u2u6",
                value: amount
            }
        ]
    }).then(tx => {
        return wallet.submitTx(tx.transaction.toBytes().toString("hex"));
    }).catch(e => {
        alert((e && e.message) || e);
    });
}

Promise.resolve(donate(5000000)); // or donate("5A")
Promise.resolve(donate(5000000)); // or donate("5A")
```

### 2. [Backend] CLI Example

This example shows how to use `kuber-client` in a Node.js environment to build a transaction.

```js
const { KuberApiProvider } = require("kuber-client");
const { CardanoKeyAsync } = require("libcardano");
const { ShelleyWallet, SimpleCip30Wallet } = require("libcardano-wallet");
const { readFileSync } = require("fs");
const { Network } = require("libcardano-wallet/cip30/types");

async function main() {
    const kuber = new KuberApiProvider('http://localhost:8081',process.env.KUBER_API_KEY);
    const testWalletSigningKey = await CardanoKeyAsync.fromCardanoCliJson(
        JSON.parse(readFileSync("payment.skey", 'utf-8'))
    );

    const shelleyWallet = new ShelleyWallet(testWalletSigningKey);
    const cip30Wallet = new SimpleCip30Wallet(kuber, kuber, shelleyWallet, Network.Testnet);

    const signedTx = await kuber.buildAndSignWithWallet(cip30Wallet,{
        outputs: [{
            address: "addr1v9f4au6ux739r5kttd4208qerumrsh6mrenvcvq82e0rpwca3u2u6",
            value: "2A"
        }],
    });

    await cip30Wallet.submitTx(signedTx.transaction.toBytes().toString("hex"));
    console.log("Transaction submitted:", signedTx);
}

Promise.resolve(main());

Promise.resolve(main());
```

### 3. Hydra Example

#### See full docs [here](https://dquadrant.github.io/kuber/hydra_docusaurus/docs/hydra-js-client/getting-started/)

This example demonstrates how to use `kuber-client` to interact with a Hydra head.

```js
const { KuberHydraApiProvider } = require("kuber-client");
const { CardanoKeyAsync } = require("libcardano");
const { ShelleyWallet, SimpleCip30Wallet } = require("libcardano-wallet");
const { readFileSync } = require("fs");

async function main() {

    const hydra = new KuberHydraApiProvider("http://localhost:8081");
    const testWalletSigningKey = await CardanoKeyAsync.fromCardanoCliJson(
        JSON.parse(readFileSync("example.sk", 'utf-8'))
    );

    const shelleyWallet = new ShelleyWallet(testWalletSigningKey);
    const cip30Wallet = new SimpleCip30Wallet(hydra, hydra, shelleyWallet, 1);

    const head = await hydra.queryHead();
    if (head.tag !== "Open") {
        throw new Error("Head is " + head.tag + ". Expected Open");
    }

    console.log("Hydra Balance", await cip30Wallet.getBalance());

    const signedTx = await hydra.buildAndSignWithWallet(cip30Wallet, {
        outputs: [{
            address: await cip30Wallet.getChangeAddress(),
            value: "2A"
        }],
        changeAddress: await cip30Wallet.getChangeAddress()
    });
    await cip30Wallet.submitTx(signedTx.transaction.toBytes().toString("hex"));
    console.log("Transaction submitted:", signedTx);
}

Promise.resolve(main());
```

#### Hydra 1 and Hydra 2

The client works with both. For Hydra 2, use Kuber 4.3.0 or newer. What is different there:

- `initialize()` opens the head directly. The state `Initial` and `abort()` belong to Hydra 1.
- A commit is a deposit into the open head. `waitForCommit()` waits until the UTxOs are in the head.
- After the fan-out the head is `Finalized`, not `Idle`. A large fan-out goes through `FanoutProgress`.

```js
const { KuberHydraApiProvider } = require("kuber-client");

async function main() {
    const hydra = new KuberHydraApiProvider("http://localhost:8081");

    await hydra.initialize(true);
    await hydra.waitForHeadState("Open");

    const utxos = ["<transaction hash>#0"];
    const commitTx = await hydra.commit({ utxos });
    // Sign commitTx and submit it with hydra.l1Api.submitTx(), then wait longer than the deposit period:
    await hydra.waitForCommit(utxos, 600000);

    await hydra.close(true);
    // After the contestation deadline. Several states make the code work with both versions:
    await hydra.fanout(true);
    await hydra.waitForHeadState(["Finalized", "Idle"]);
}

Promise.resolve(main());
```

### Retries

A provider repeats requests if you pass `{ maxRetries: 3, delayInMS: 500 }` as its last argument.
It does so after no answer, status 429 and status 5xx, but not after an error that Kuber itself reports, such as `InsufficientInput`.

