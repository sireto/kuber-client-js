
import { error } from 'console';
import * as fs from 'fs';
import * as path from 'path';
import { HydraTestParticipant } from './HydraTestParticipant';
import { Value } from 'libcardano'; // Import Value
import { KuberHydraApiProvider } from '../service/KuberHydraApiProvider';
import { HydraHeadState } from '../utils/hydraTypes';
import type { TxSignResult } from 'libcardano-wallet';

export interface ParticipantConfig {
  httpUrl: string;
  fundKeyFile: string;
  nodeKeyFile: string;
}

export interface ClusterConfig {
  participants: ParticipantConfig[];
  /** How long to wait for commits to reach the head. Must be longer than the deposit period of the Hydra nodes. */
  commitTimeoutMs?: number;
}

// Hydra 1 waits in Initial for the commits of all parties. Hydra 2 opens the head directly.
const INITIALIZED: HydraHeadState[] = ["Initial", "Open"];
// After the fan-out Hydra 1 is Idle again, Hydra 2 stays Finalized.
const FINISHED: HydraHeadState[] = ["Idle", "Finalized"];

export class HydraTestCluster {
  private clusterConfig: ClusterConfig;
  private participants: HydraTestParticipant[] = [];

  /**
   * Scans a devnet folder and creates ParticipantConfig for all participants.
   * The devnet must be running already. Choose its versions when starting it, for example
   * `CARDANO_NODE_VERSION=11.2.4 HYDRA_VERSION=2.5.0 ./reset-cluster.sh`.
   * Expected folder structure:
   *   - devnet/
   *     - credentials/
   *       - alice-funds.sk, alice-hydra.sk
   *       - bob-funds.sk, bob-hydra.sk
   *       - carol-funds.sk, carol-hydra.sk
   * @see {@link https://dquadrant.github.io/kuber/hydra_docusaurus/docs/hydra-js-client/local-devnet | Local devnet setup}
   * @param devnetPath - Path to the devnet folder (e.g., "/path/to/kuber-hydra/devnet")
   * @returns Array of ParticipantConfig objects for alice, bob, and carol
   */
  public static scanDevnetFolder(devnetPath: string,docker_host="localhost",start_port=8082): ParticipantConfig[] {
    const credentialsPath = path.join(devnetPath, 'credentials');
    const participants: ParticipantConfig[] = [];
    const participantNames = ['alice', 'bob', 'carol'];
    const baseUrls = [`http://${docker_host}:${start_port}`, `http://${docker_host}:${start_port + 1}`, `http://${docker_host}:${start_port + 2}`];

    for (let i = 0; i < participantNames.length; i++) {
      const name = participantNames[i];
      const fundKeyFile = path.join(credentialsPath, `${name}-funds.sk`);
      const nodeKeyFile = path.join(credentialsPath, `${name}-hydra.sk`);

      // Verify that both key files exist
      if (!fs.existsSync(fundKeyFile)) {
        throw new Error(`Fund key file not found: ${fundKeyFile}`);
      }
      if (!fs.existsSync(nodeKeyFile)) {
        throw new Error(`Node key file not found: ${nodeKeyFile}`);
      }

      participants.push({
        httpUrl: baseUrls[i],
        fundKeyFile,
        nodeKeyFile,
      });
    }

    return participants;
  }

  constructor(initialConfig?: ClusterConfig) {
    this.clusterConfig = initialConfig || { participants: [] };
    this.loadParticipants();
  }

  private loadParticipants(): void {
    this.participants = this.clusterConfig.participants.map(
      (p) => new HydraTestParticipant(p.httpUrl, p.fundKeyFile, p.nodeKeyFile)
    );
  }

  public addParticipantConfig(httpUrl: string, fundKeyFile: string, nodeKeyFile: string): void {
    const newParticipantConfig = { httpUrl, fundKeyFile, nodeKeyFile };
    this.clusterConfig.participants.push(newParticipantConfig);
    this.participants.push(new HydraTestParticipant(httpUrl, fundKeyFile, nodeKeyFile));
  }

  public getParticipant(participantIndex: number): HydraTestParticipant | undefined {
    if (participantIndex >= 0 && participantIndex < this.participants.length) {
      return this.participants[participantIndex];
    }
    return undefined;
  }

  public getAllParticipants(): HydraTestParticipant[] {
    return this.participants;
  }

  public async checkAllParticipantsHaveFunds(minAmount: bigint = 1000000n): Promise<boolean> {
    for (const participant of this.participants) {
      const hasFunds = await participant.hasFunds(minAmount);
      if (!hasFunds) {
        console.warn(`Participant ${participant.getKuberHydraUrl()} does not have sufficient funds.`);
        return false;
      }
    }
    return true;
  }


  private async transitionFinishedToInitialized(hydra: KuberHydraApiProvider): Promise<void> {
    console.log(`[Cluster Transition] from: ${FINISHED.join("/")} to: ${INITIALIZED.join("/")}`)
    await hydra.initialize(true);
    await hydra.waitForHeadState(INITIALIZED, 180000);
  }

  /** Commits funds of every participant. With Hydra 1 this opens the head, with Hydra 2 it is open already. */
  private async transitionInitializedToOpen(): Promise<void> {
    console.log(`[Cluster Transition] from: ${INITIALIZED.join("/")} to: Open`)
    const committed: string[] = [];

    for (const participant of this.participants) {
      const hydra = participant.getKuberHydraApiProvider();
      const cip30Wallet = await participant.getCip30Wallet();
      const walletAddress = (await cip30Wallet.getChangeAddress()).toBech32();
      const head = await hydra.queryHead();

      // Only an Initial head lists commits.
      const commits = Object.values(head.contents?.committed ?? {});
      if (commits.some((utxos) => Object.values(utxos).some((utxo) => utxo.address == walletAddress))) {
        console.log(`Participant ${walletAddress} has already committed. Used url: ${participant.getKuberHydraUrl()}`);
        continue;
      }
      const l1Utxos = await hydra.l1Api.queryUTxOByAddress(walletAddress);
      if (l1Utxos.length === 0) {
        throw new Error(`not enough balance on ${walletAddress} in l1Chain for ${participant.getKuberHydraUrl()}`);
      }
      const selectedUtxos = l1Utxos.filter((x) => x.txOut.value.greaterThan(Value.fromString("4A")));
      if (selectedUtxos.length === 0) {
        throw new Error(`not enough balance on ${walletAddress} in l1Chain for ${participant.getKuberHydraUrl()}`);
      }
      const txIn = selectedUtxos[0].txIn;
      const utxo = `${txIn.txHash.toString("hex")}#${txIn.index}`;
      const commitResult = await hydra.commit({ utxos: [utxo] });
      const signResult: TxSignResult = await cip30Wallet.signTx(commitResult.cborHex);

      await hydra.l1Api.submitTx(signResult.transaction.toBytes().toString("hex"));
      await hydra.l1Api.waitForUtxoConsumption(selectedUtxos[0].txIn, 280000, true);
      committed.push(utxo);
    }
    const hydra = this.participants[0].getKuberHydraApiProvider();
    await hydra.waitForHeadState("Open", 180000, true);
    await hydra.waitForCommit(committed, this.clusterConfig.commitTimeoutMs, true);
  }

  private async transitionOpenToClose(hydra: KuberHydraApiProvider): Promise<void> {
    console.log(`[Cluster Transition] from: Open to: Closed`)
    await hydra.close(true);
    await hydra.waitForHeadState("Closed", 180000, true);
  }

  private async transitionClosedToFanoutReady(hydra: KuberHydraApiProvider): Promise<void> {
    console.log(`[Cluster Transition] from: Closed to: FanoutReady`);
    const head = await hydra.queryHead();
    const now = Date.now();
    // A head may lack the deadline. It is at most two contestation periods away.
    const deadline = new Date(
      head.contents?.contestationDeadline ?? now + 2000 * (head.contents?.parameters?.contestationPeriod ?? 60),
    );
    const target = Math.max(now, deadline.getTime()) + 3 * 60 * 1000; // +3 min
    const waitMs = target - now;                                // ms until deadline+3 min
    const waitSec = Math.ceil(waitMs / 1000);                   // seconds, rounded up

    console.log(
      `ContestationDeadline: ${deadline.toISOString()}, ` +
      `Current date: ${new Date(now).toISOString()}, ` +
      `Waiting until: ${new Date(target).toISOString()}, ` +
      `waitSec: ${waitSec})`
    );

    await hydra.waitWhile(
      (currentHead) => {
        // A head may lack the flag. Then the deadline counts, and the chain can be some seconds behind the clock.
        return currentHead.contents?.readyToFanoutSent ?? Date.now() > deadline.getTime() + 10000;
      },
      waitMs
    );

    console.log(`[Cluster Transition] Transition closed→FanoutReady completed`);
  }

  /** Ends the head, whatever state it is in. */
  private async transitionToFinished(hydra: KuberHydraApiProvider): Promise<void> {
    const { tag } = await hydra.queryHead();
    console.log(`[Cluster Transition] from: ${tag} to: ${FINISHED.join("/")}`)
    if (tag === "Initial") {
      await hydra.abort(true);
    }
    if (tag === "Open") {
      await this.transitionOpenToClose(hydra);
    }
    if (tag === "Open" || tag === "Closed") {
      await this.transitionClosedToFanoutReady(hydra);
      await hydra.fanout(true);
    }
    await hydra.waitForHeadState(FINISHED, 180000);
  }


  /** With Hydra 2, which has no Initial state, this leaves a new, empty head in Open. */
  public async resetClusterToInitialState(): Promise<void> {
    const participant = this.participants[0];
    const hydra = participant.getKuberHydraApiProvider();
    const participantUrl = participant.getKuberHydraUrl();

    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await hydra.queryHead();

      if (head.tag === "Initial") {
        console.log(`Head is already in Initial state for ${participantUrl}`);
        return;
      }
      console.log(`[Cluster Reset] from: ${head.tag} to: Initial`);

      try {
        await this.transitionToFinished(hydra);
        await this.transitionFinishedToInitialized(hydra);
        return;
      } catch (error) {
        if (attempt === 2) {
          throw error;
        }
      }
    }
  }

  public async resetClusterToOpenState(): Promise<void> {
    const participant = this.participants[0];
    const hydra = participant.getKuberHydraApiProvider();
    const head = await hydra.queryHead();
    const participantUrl = participant.getKuberHydraUrl();


    if (head.tag === "Open") {
      console.log(`Head is already in Open state for ${participantUrl}`);
      return;
    }
    console.log(`[Cluster Reset] from: ${head.tag} to: Open`)

    if (head.tag !== "Initial") {
      await this.transitionToFinished(hydra);
      await this.transitionFinishedToInitialized(hydra);
    }
    await this.transitionInitializedToOpen();
  }

  public async resetClusterToClosedState(options?: { fanoutReady?: boolean }): Promise<void> {
    const participant = this.participants[0];
    const hydra = participant.getKuberHydraApiProvider();
    let head = await hydra.queryHead();
    const participantUrl = participant.getKuberHydraUrl();

    if (head.tag === "Closed") {
      console.log(`[Cluster Reset] from: ${head.tag} to: Closed`)
      console.log(`Head is already in Closed state for ${participantUrl}`);
      if (options?.fanoutReady) {
        if (!head.contents?.readyToFanoutSent) {
          await this.transitionClosedToFanoutReady(hydra);
          return
        } else { // already in ready to fanout state
          console.log("Already ready to fanout");
          return;
        }
      } else if (head.contents?.readyToFanoutSent) {
        await this.resetClusterToOpenState();
      } else {
        return;
      }
    }

    // Ensure it's in Open state first
    if (head.tag !== "Open") {
      console.log(`[Cluster Reset] from: ${head.tag} to: Closed, Start by resetting to Open`)
      await this.resetClusterToOpenState();
      head = await hydra.queryHead(); // Re-query head state after transition
    }

    if (head.tag === "Open") {
      await this.transitionOpenToClose(hydra);
      if (options) {
        await this.resetClusterToClosedState(options);
      }
    } else {
      console.warn(`Could not transition to Closed state for ${participantUrl}. Current state: ${head.tag}`);
    }
  }

  public async resetCluster(targetState: HydraHeadState): Promise<void> {
    const participant = this.participants[0];
    const hydra = participant.getKuberHydraApiProvider();
    let head = await hydra.queryHead();
    const participantUrl = participant.getKuberHydraUrl();

    if (targetState === head.tag) {
      console.log(`Head is already in ${targetState} state for ${participantUrl}`);
      return;
    }

    let expected: HydraHeadState[] = [targetState];
    switch (targetState) {
      case "Idle":
      case "Finalized":
        await this.transitionToFinished(hydra);
        expected = FINISHED;
        break;
      case "Initial":
        await this.resetClusterToInitialState();
        expected = INITIALIZED;
        break;
      case "Open":
        await this.resetClusterToOpenState();
        break;
      case "Closed":
        await this.resetClusterToClosedState();
        break;
      default:
        throw new Error(`Unsupported target state: ${targetState}`);
    }

    // Verify final state
    head = await hydra.queryHead();
    if (!expected.includes(head.tag)) {
      throw new Error(`Failed to transition to ${targetState}. Current state: ${head.tag}`);
    }
    console.log(`Cluster successfully reset to ${targetState} state (actual: ${head.tag}).`);
  }

  public clearConfig(): void {
    this.clusterConfig.participants = [];
    this.participants = [];
  }
}
