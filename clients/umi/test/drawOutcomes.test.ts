import { drawJellybean } from '@mallow-labs/mallow-gumball';
import {
  createAccount,
  setComputeUnitLimit,
  transferSol,
} from '@metaplex-foundation/mpl-toolbox';
import {
  generateSigner,
  lamports,
  PublicKey,
  publicKey,
  Signer,
  some,
  transactionBuilder,
  Umi,
} from '@metaplex-foundation/umi';
import { PublicKey as Web3PublicKey } from '@solana/web3.js';
import test from 'ava';
import {
  FailedTransactionMetadata,
  TransactionMetadata,
} from 'litesvm/dist/internal';
import {
  fetchJellybeanMachineWithItems,
  fetchUnclaimedPrizesFromSeeds,
  findUnclaimedPrizesPda,
} from '../src';
import {
  create,
  createCoreAsset,
  createMasterEdition,
  createUmi,
  DEFAULT_SOL_PAYMENT_LAMPORTS,
  yesterday,
} from './_setup';
import { getSvm } from './litesvm/svm';

// The draw's seed subtracts the clock, so pinning the clock picks the outcome. A
// machine with N units left reaches every unit within N consecutive seconds, and
// these machines hold at most three. Tests are serial because the pin is process-wide.
const PINNED_SECONDS = [1_800_000_000, 1_800_000_001, 1_800_000_002];
const realNow = Date.now;
const pinClock = (seconds: number) => {
  Date.now = () => seconds * 1000;
};
test.afterEach.always(() => {
  Date.now = realNow;
});

const MPL_CORE_PROGRAM_ID = publicKey(
  'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'
);
const SYSTEM_PROGRAM_ID = publicKey('11111111111111111111111111111111');
const TX_FEE_LAMPORTS = 5_000n;
// `UnclaimedPrizes::space(1)` in the program.
const UNCLAIMED_PRIZES_SIZE_WITH_ONE_PRIZE = 82;
const PRICE_LAMPORTS = DEFAULT_SOL_PAYMENT_LAMPORTS.basisPoints;

type Mixed = {
  sellerUmi: Umi;
  jellybeanMachine: PublicKey;
  printFeeAccount?: PublicKey;
};

const createMixedMachine = async (
  printFee?: bigint,
  printFeeAddress?: PublicKey
): Promise<Mixed> => {
  const sellerUmi = await createUmi();
  const asset = await createCoreAsset(sellerUmi);
  // Only an edition of more than one pays the print fee.
  const edition = await createMasterEdition(sellerUmi, {
    maxSupply: printFee != null ? 2 : 1,
  });
  const printFeeAccount =
    printFee != null
      ? (printFeeAddress ?? generateSigner(sellerUmi).publicKey)
      : undefined;

  const jellybeanMachine = await create(sellerUmi, {
    args: {
      uri: 'https://example.com',
      feeAccounts: [
        { address: sellerUmi.identity.publicKey, basisPoints: 10000 },
      ],
      printFeeConfig:
        printFee != null
          ? { address: printFeeAccount!, amount: printFee }
          : undefined,
    },
    items: [{ asset: asset.publicKey }, { collection: edition.publicKey }],
    startSale: true,
  });

  return { sellerUmi, jellybeanMachine, printFeeAccount };
};

const draw = (buyerUmi: Umi, machine: Mixed) =>
  drawJellybean(buyerUmi, {
    jellybeanMachine: machine.jellybeanMachine,
    mintArgs: {
      solPayment: some({ feeAccounts: [machine.sellerUmi.identity.publicKey] }),
    },
    printFeeAccount: machine.printFeeAccount,
  });

const fundedBuyer = async (umi: Umi, amount: bigint) => {
  const buyer = generateSigner(umi);
  await umi.rpc.airdrop(buyer.publicKey, lamports(amount));
  return { buyer, buyerUmi: await createUmi(buyer) };
};

/** The rent a first draw pays, and the rent floor of a wallet. */
const getRents = async (umi: Umi) => ({
  prizes: (await umi.rpc.getRent(UNCLAIMED_PRIZES_SIZE_WITH_ONE_PRIZE))
    .basisPoints,
  floor: (await umi.rpc.getRent(0)).basisPoints,
});

const getEscrow = async (machine: Mixed) => {
  const { items } = await fetchJellybeanMachineWithItems(
    machine.sellerUmi,
    machine.jellybeanMachine
  );
  return BigInt(items[1].escrowAmount);
};

const getDrawnItem = async (
  umi: Umi,
  jellybeanMachine: PublicKey,
  buyer: Signer
) =>
  (
    await fetchUnclaimedPrizesFromSeeds(umi, {
      jellybeanMachine,
      buyer: buyer.publicKey,
    })
  ).prizes[0].itemIndex;

test.serial('the pinned clock reaches both outcomes', async (t) => {
  const drawn = new Set<number>();
  for (const seconds of PINNED_SECONDS) {
    pinClock(seconds);
    const machine = await createMixedMachine();
    const { buyer, buyerUmi } = await fundedBuyer(
      machine.sellerUmi,
      1_000_000_000n
    );
    await draw(buyerUmi, machine).sendAndConfirm(buyerUmi);
    drawn.add(
      await getDrawnItem(machine.sellerUmi, machine.jellybeanMachine, buyer)
    );
  }
  t.deepEqual([...drawn].sort(), [0, 1]);
});

test.serial(
  'a payer one lamport short of the worst case fails on every outcome',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const machine = await createMixedMachine();
      const { prizes, floor } = await getRents(machine.sellerUmi);
      const escrow = await getEscrow(machine);
      const { buyerUmi } = await fundedBuyer(
        machine.sellerUmi,
        TX_FEE_LAMPORTS + PRICE_LAMPORTS + prizes + escrow + floor - 1n
      );

      await t.throwsAsync(
        () => draw(buyerUmi, machine).sendAndConfirm(buyerUmi),
        {
          message: /InsufficientFunds/,
        }
      );
    }
  }
);

test.serial(
  'a payer holding exactly the worst case succeeds on every outcome',
  async (t) => {
    const leftovers = new Set<bigint>();
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const machine = await createMixedMachine();
      const { prizes, floor } = await getRents(machine.sellerUmi);
      const escrow = await getEscrow(machine);
      const { buyer, buyerUmi } = await fundedBuyer(
        machine.sellerUmi,
        TX_FEE_LAMPORTS + PRICE_LAMPORTS + prizes + escrow + floor
      );

      await draw(buyerUmi, machine).sendAndConfirm(buyerUmi);

      const item = await getDrawnItem(
        machine.sellerUmi,
        machine.jellybeanMachine,
        buyer
      );
      const left = (await machine.sellerUmi.rpc.getBalance(buyer.publicKey))
        .basisPoints;
      // Only the edition charges the escrow; the one-of-one leaves it with the buyer.
      t.is(left, item === 1 ? floor : floor + escrow);
      leftovers.add(left);
    }
    t.is(leftovers.size, 2);
  }
);

test.serial('the print fee counts towards the worst case', async (t) => {
  const printFee = 11_000_000n;
  for (const seconds of PINNED_SECONDS) {
    pinClock(seconds);
    const machine = await createMixedMachine(printFee);
    const { prizes, floor } = await getRents(machine.sellerUmi);
    const escrow = await getEscrow(machine);
    const { buyerUmi } = await fundedBuyer(
      machine.sellerUmi,
      // Enough for the escrow, not for the escrow and the print fee.
      TX_FEE_LAMPORTS + PRICE_LAMPORTS + prizes + escrow + printFee + floor - 1n
    );

    await t.throwsAsync(
      () => draw(buyerUmi, machine).sendAndConfirm(buyerUmi),
      {
        message: /InsufficientFunds/,
      }
    );
  }
});

test.serial(
  'a missing or wrong print fee account fails on every outcome',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      for (const printFeeAccount of [undefined, 'wrong'] as const) {
        const machine = await createMixedMachine(11_000_000n);
        const { buyer, buyerUmi } = await fundedBuyer(
          machine.sellerUmi,
          1_000_000_000n
        );

        const error = await t.throwsAsync(() =>
          draw(buyerUmi, {
            ...machine,
            printFeeAccount:
              printFeeAccount === 'wrong' ? buyer.publicKey : undefined,
          }).sendAndConfirm(buyerUmi)
        );
        t.regex(error!.message, /PublicKeyMismatch/);
      }
    }
  }
);

test.serial(
  'a print fee that leaves its account below the rent floor fails on every outcome',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      // An empty account the fee does not make rent-exempt.
      const machine = await createMixedMachine(1_000n);
      const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

      await t.throwsAsync(
        () => draw(buyerUmi, machine).sendAndConfirm(buyerUmi),
        {
          message: /InvalidPrintFeeAccount/,
        }
      );
    }
  }
);

test.serial(
  'a print fee sent to an executable account fails on every outcome',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const machine = await createMixedMachine(
        11_000_000n,
        MPL_CORE_PROGRAM_ID
      );
      const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

      await t.throwsAsync(
        () => draw(buyerUmi, machine).sendAndConfirm(buyerUmi),
        {
          message: /InvalidPrintFeeAccount/,
        }
      );
    }
  }
);

for (const [name, space, programId] of [
  ['carries data', 8, SYSTEM_PROGRAM_ID],
  ['belongs to another program', 0, MPL_CORE_PROGRAM_ID],
] as const) {
  test.serial(`a payer that ${name} fails on every outcome`, async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const sellerUmi = await createUmi();
      const asset = await createCoreAsset(sellerUmi);
      const edition = await createMasterEdition(sellerUmi, { maxSupply: 1 });
      // No SOL price, so the item charges are this payer's only system debits.
      const jellybeanMachine = await create(sellerUmi, {
        items: [{ asset: asset.publicKey }, { collection: edition.publicKey }],
        guards: { startDate: { date: yesterday() } },
        startSale: true,
      });

      // The payer can sign, but `Transfer` refuses to debit it. Funding the prize
      // account up front spares it every debit that a one-of-one would need.
      const payer = generateSigner(sellerUmi);
      const feePayer = generateSigner(sellerUmi);
      await sellerUmi.rpc.airdrop(feePayer.publicKey, lamports(1_000_000_000n));
      await createAccount(sellerUmi, {
        newAccount: payer,
        lamports: lamports(1_000_000_000n),
        space,
        programId,
      }).sendAndConfirm(sellerUmi);
      const [unclaimedPrizes] = findUnclaimedPrizesPda(sellerUmi, {
        jellybeanMachine,
        buyer: payer.publicKey,
      });
      const { prizes } = await getRents(sellerUmi);
      await sellerUmi.rpc.airdrop(unclaimedPrizes, lamports(prizes));

      const payerUmi = await createUmi(payer);
      await t.throwsAsync(
        () =>
          drawJellybean(payerUmi, { jellybeanMachine })
            .setFeePayer(feePayer)
            .sendAndConfirm(payerUmi),
        { message: /InvalidPayer/ }
      );
    }
  });
}

test.serial(
  'a print fee that covers the rent floor of an empty account draws on every outcome',
  async (t) => {
    const drawn = new Set<number>();
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const umi = await createUmi();
      const { floor } = await getRents(umi);
      const machine = await createMixedMachine(floor);
      const { buyer, buyerUmi } = await fundedBuyer(
        machine.sellerUmi,
        1_000_000_000n
      );

      await draw(buyerUmi, machine).sendAndConfirm(buyerUmi);

      drawn.add(
        await getDrawnItem(machine.sellerUmi, machine.jellybeanMachine, buyer)
      );
    }
    t.deepEqual([...drawn].sort(), [0, 1]);
  }
);

test.serial(
  'a fee-fronted buyer holding nothing draws on every outcome',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const machine = await createMixedMachine();
      const { sellerUmi } = machine;
      const { prizes, floor } = await getRents(sellerUmi);
      const escrow = await getEscrow(machine);

      // buildDrawJellybeanTxs' advance for a buyer with no SOL beyond the price:
      // the rent of what the draw creates, the largest escrow, and the rent floor.
      const auth = generateSigner(sellerUmi);
      await sellerUmi.rpc.airdrop(auth.publicKey, lamports(1_000_000_000n));
      const { buyer, buyerUmi } = await fundedBuyer(sellerUmi, PRICE_LAMPORTS);

      await transferSol(buyerUmi, {
        source: auth,
        destination: buyer.publicKey,
        amount: lamports(prizes + escrow + floor),
      })
        .add(draw(buyerUmi, machine))
        .setFeePayer(auth)
        .sendAndConfirm(buyerUmi);

      const item = await getDrawnItem(
        sellerUmi,
        machine.jellybeanMachine,
        buyer
      );
      const left = (await sellerUmi.rpc.getBalance(buyer.publicKey))
        .basisPoints;
      t.is(left, item === 1 ? floor : floor + escrow);
    }
  }
);

test.serial(
  'once only one-of-ones remain a draw can spend the whole balance',
  async (t) => {
    for (const seconds of PINNED_SECONDS) {
      pinClock(seconds);
      const machine = await createMixedMachine();
      const { sellerUmi, jellybeanMachine } = machine;
      const rich = await fundedBuyer(sellerUmi, 1_000_000_000n);
      await draw(rich.buyerUmi, machine).sendAndConfirm(rich.buyerUmi);
      const firstItem = await getDrawnItem(
        sellerUmi,
        jellybeanMachine,
        rich.buyer
      );
      if (firstItem !== 1) continue;

      const { prizes } = await getRents(sellerUmi);
      const { buyer, buyerUmi } = await fundedBuyer(
        sellerUmi,
        TX_FEE_LAMPORTS + PRICE_LAMPORTS + prizes
      );

      await draw(buyerUmi, machine).sendAndConfirm(buyerUmi);

      t.is((await sellerUmi.rpc.getBalance(buyer.publicKey)).basisPoints, 0n);
    }
    t.pass();
  }
);

const SLOT_HASHES_SYSVAR = new Web3PublicKey(
  'SysvarS1otHashes111111111111111111111111111'
);
const JELLYBEAN_PROGRAM_ID = 'J3LLYcm8V5hJRzCKENRPW3yGdQ6xU8Nie8jr3mU88eqq';

/**
 * Compute a unix timestamp (seconds) that makes `draw` land on
 * `targetSupplyIndex` out of `remainingSupply` given LiteSVM's current
 * SlotHashes sysvar.
 */
const secondsForTargetSupplyIndex = (
  targetSupplyIndex: bigint,
  remainingSupply: bigint
): number => {
  const slotHashesAcc = getSvm().getAccount(SLOT_HASHES_SYSVAR.toBytes());
  if (!slotHashesAcc) {
    throw new Error('SlotHashes sysvar missing from LiteSVM');
  }
  const data = Buffer.from(slotHashesAcc.data());
  const mostRecent = data.readBigUInt64LE(12);
  const base = 1_800_000_000n;
  // Program computes: seed = mostRecent.saturating_sub(seconds); target = seed % remainingSupply.
  // Pick offset in [0, remainingSupply) so (mostRecent - (base + offset)) % remainingSupply === targetSupplyIndex.
  const currentRem = (mostRecent - base) % remainingSupply;
  const offset =
    (currentRem - targetSupplyIndex + remainingSupply) % remainingSupply;
  return Number(base + offset);
};

const parseJellybeanCu = (logs: string[]): number => {
  const re = new RegExp(
    `Program ${JELLYBEAN_PROGRAM_ID} consumed (\\d+) of \\d+ compute units`
  );
  // The last matching line is the outer `draw` invocation (not the inner emit_cpi self-CPI).
  const matches = logs.map((line) => line.match(re)).filter(Boolean);
  if (matches.length === 0) {
    throw new Error(`No jellybean compute log found in:\n${logs.join('\n')}`);
  }
  return Number(matches[matches.length - 1]![1]);
};

const simulateAndMeasureDraw = async (
  buyerUmi: Umi,
  machine: Mixed,
  options?: { computeUnitLimit?: number; trailingTransferTo?: PublicKey }
) => {
  let builder = transactionBuilder();
  if (options?.computeUnitLimit !== undefined) {
    builder = builder.add(
      setComputeUnitLimit(buyerUmi, { units: options.computeUnitLimit })
    );
  }
  builder = builder.add(draw(buyerUmi, machine));
  if (options?.trailingTransferTo !== undefined) {
    builder = builder.add(
      transferSol(buyerUmi, {
        destination: options.trailingTransferTo,
        amount: lamports(1_000_000n),
      })
    );
  }
  const signed = await builder.buildAndSign(buyerUmi);
  const raw = buyerUmi.transactions.serialize(signed);

  const svm = getSvm();
  svm.warpToSlot(svm.getClock().slot + 1n);
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  svm.setClock(clock);

  const sigCount = raw[0];
  const isVersioned = (raw[1 + sigCount * 64] & 0x80) !== 0;
  const res = isVersioned
    ? svm.simulateVersionedTransaction(raw)
    : svm.simulateLegacyTransaction(raw);

  if (res instanceof FailedTransactionMetadata) {
    throw new Error(
      `Draw simulation failed: ${res.err()}\n${res.meta().logs().join('\n')}`
    );
  }
  const meta = res.meta();
  const logs = meta.logs();

  // Read the last appended Prize from the simulated UnclaimedPrizes PDA.
  const [unclaimedPda] = findUnclaimedPrizesPda(buyerUmi, {
    jellybeanMachine: machine.jellybeanMachine,
    buyer: buyerUmi.identity.publicKey,
  });
  const unclaimedBytes = new Web3PublicKey(unclaimedPda).toBytes();
  const postEntry = res
    .postAccounts()
    .find(
      (entry) =>
        entry.address.length === unclaimedBytes.length &&
        entry.address.every((b, idx) => b === unclaimedBytes[idx])
    );
  if (!postEntry) {
    throw new Error('UnclaimedPrizes account missing from postAccounts');
  }
  const accData = Buffer.from(postEntry.account().data());
  const prizeCount = accData.readUInt32LE(73);
  const lastPrizeOffset = 77 + (prizeCount - 1) * 5;
  const drawnItemIndex = accData.readUInt8(lastPrizeOffset);
  const drawnEditionNumber = accData.readUInt32LE(lastPrizeOffset + 1);

  return {
    totalCu: Number(meta.computeUnitsConsumed()),
    jellybeanCu: parseJellybeanCu(logs),
    logs,
    drawnItemIndex,
    drawnEditionNumber,
  };
};

const sendAndMeasureDraw = async (
  buyerUmi: Umi,
  machine: Mixed,
  options?: { computeUnitLimit?: number; trailingTransferTo?: PublicKey }
) => {
  let builder = transactionBuilder();
  if (options?.computeUnitLimit !== undefined) {
    builder = builder.add(
      setComputeUnitLimit(buyerUmi, { units: options.computeUnitLimit })
    );
  }
  builder = builder.add(draw(buyerUmi, machine));
  if (options?.trailingTransferTo !== undefined) {
    builder = builder.add(
      transferSol(buyerUmi, {
        destination: options.trailingTransferTo,
        amount: lamports(1_000_000n),
      })
    );
  }
  const signed = await builder.buildAndSign(buyerUmi);
  const raw = buyerUmi.transactions.serialize(signed);

  const svm = getSvm();
  svm.warpToSlot(svm.getClock().slot + 1n);
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  svm.setClock(clock);

  const sigCount = raw[0];
  const isVersioned = (raw[1 + sigCount * 64] & 0x80) !== 0;
  const res = isVersioned
    ? svm.sendVersionedTransaction(raw)
    : svm.sendLegacyTransaction(raw);

  if (res instanceof FailedTransactionMetadata) {
    throw new Error(
      `Draw transaction failed: ${res.err()}\n${res.meta().logs().join('\n')}`
    );
  }
  const meta = res as TransactionMetadata;
  const logs = meta.logs();
  return {
    totalCu: Number(meta.computeUnitsConsumed()),
    jellybeanCu: parseJellybeanCu(logs),
    logs,
  };
};

/**
 * Create a realistic mixed machine with `oneOfOneCount` one-of-ones followed by
 * a master edition at index `oneOfOneCount` (so 100 one-of-ones puts the
 * master edition at 3-digit index 100).
 */
const createLargeMixedMachine = async (
  oneOfOneCount: number,
  options?: { printFee?: bigint; editionMaxSupply?: number }
): Promise<Mixed & { totalSupply: bigint; lastIndex: number }> => {
  const sellerUmi = await createUmi();
  const items: { asset?: PublicKey; collection?: PublicKey }[] = [];
  for (let i = 0; i < oneOfOneCount; i++) {
    const asset = await createCoreAsset(sellerUmi);
    items.push({ asset: asset.publicKey });
  }
  const editionMaxSupply = options?.editionMaxSupply ?? 2;
  const edition = await createMasterEdition(sellerUmi, {
    maxSupply: editionMaxSupply,
  });
  items.push({ collection: edition.publicKey });

  const printFee = options?.printFee;
  const printFeeAccount =
    printFee != null ? generateSigner(sellerUmi).publicKey : undefined;

  const jellybeanMachine = await create(sellerUmi, {
    args: {
      uri: 'https://example.com',
      feeAccounts: [
        { address: sellerUmi.identity.publicKey, basisPoints: 10000 },
      ],
      printFeeConfig:
        printFee != null
          ? { address: printFeeAccount!, amount: printFee }
          : undefined,
    },
    items,
    startSale: true,
  });

  return {
    sellerUmi,
    jellybeanMachine,
    printFeeAccount,
    totalSupply: BigInt(oneOfOneCount + editionMaxSupply),
    lastIndex: oneOfOneCount,
  };
};

test.serial(
  'cheapest and dearest outcomes in a mixed 101-item machine use identical compute and emit no index log',
  async (t) => {
    const printFee = 11_000_000n;
    const machine = await createLargeMixedMachine(100, { printFee });
    const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

    pinClock(secondsForTargetSupplyIndex(0n, machine.totalSupply));
    const resCheapest = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resCheapest.drawnItemIndex, 0);
    t.is(resCheapest.drawnEditionNumber, 1);

    pinClock(secondsForTargetSupplyIndex(50n, machine.totalSupply));
    const resMid = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resMid.drawnItemIndex, 50);
    t.is(resMid.drawnEditionNumber, 1);

    pinClock(secondsForTargetSupplyIndex(100n, machine.totalSupply));
    const resDearest = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resDearest.drawnItemIndex, 100);
    t.is(resDearest.drawnEditionNumber, 1);

    t.log(
      `CU (mixed 101 items w/ print fee): idx0(1/1) total=${resCheapest.totalCu} jb=${resCheapest.jellybeanCu} | idx50(1/1) total=${resMid.totalCu} jb=${resMid.jellybeanCu} | idx100(ed) total=${resDearest.totalCu} jb=${resDearest.jellybeanCu}`
    );

    for (const logs of [resCheapest.logs, resMid.logs, resDearest.logs]) {
      t.false(
        logs.some((line) => line.includes('Drew item at index:')),
        'draw must not log item index/edition via msg!'
      );
    }

    t.is(resCheapest.jellybeanCu, resMid.jellybeanCu);
    t.is(resCheapest.jellybeanCu, resDearest.jellybeanCu);
    t.is(resCheapest.totalCu, resMid.totalCu);
    t.is(resCheapest.totalCu, resDearest.totalCu);
  }
);

test.serial(
  'a tight compute limit cannot pass the cheapest outcome while failing the dearest (including with a trailing instruction)',
  async (t) => {
    const printFee = 11_000_000n;
    const trailingDest = generateSigner(await createUmi()).publicKey;

    // On the exact same machine and buyer (matching an attacker re-rolling the
    // same transaction across slots/timestamps), simulate every outcome across
    // all 102 supply units (100 one-of-ones + 2 edition prints) and verify
    // zero CU variance and identical pass/fail thresholds at exact CU and CU-1.
    const machine = await createLargeMixedMachine(100, { printFee });
    const { buyer, buyerUmi } = await fundedBuyer(
      machine.sellerUmi,
      1_000_000_000n
    );

    const uniqueTotalCus = new Set<number>();
    const uniqueJbCus = new Set<number>();
    const seenIndices = new Set<number>();
    for (let target = 0n; target < machine.totalSupply; target++) {
      pinClock(secondsForTargetSupplyIndex(target, machine.totalSupply));
      const res = await simulateAndMeasureDraw(buyerUmi, machine, {
        computeUnitLimit: 200_000,
      });
      uniqueTotalCus.add(res.totalCu);
      uniqueJbCus.add(res.jellybeanCu);
      seenIndices.add(res.drawnItemIndex);
    }
    t.is(seenIndices.size, 101);
    t.is(
      uniqueTotalCus.size,
      1,
      `all 102 outcomes must share one total CU: ${[...uniqueTotalCus]}`
    );
    t.is(
      uniqueJbCus.size,
      1,
      `all 102 outcomes must share one jellybean CU: ${[...uniqueJbCus]}`
    );

    const exactPlainCu = [...uniqueTotalCus][0];

    // At exact CU: both cheapest (idx 0, 1/1) and dearest (idx 100, edition) succeed.
    // At exact CU - 1: both fail.
    for (const [label, targetIdx] of [
      ['cheapest', 0n],
      ['dearest', 100n],
    ] as const) {
      pinClock(secondsForTargetSupplyIndex(targetIdx, machine.totalSupply));
      const passRes = await simulateAndMeasureDraw(buyerUmi, machine, {
        computeUnitLimit: exactPlainCu,
      });
      t.is(passRes.drawnItemIndex, Number(targetIdx));
      t.is(passRes.totalCu, exactPlainCu, `${label} exact CU`);

      pinClock(secondsForTargetSupplyIndex(targetIdx, machine.totalSupply));
      await t.throwsAsync(
        () =>
          simulateAndMeasureDraw(buyerUmi, machine, {
            computeUnitLimit: exactPlainCu - 1,
          }),
        undefined,
        `${label} should fail at CU limit ${exactPlainCu - 1}`
      );
    }

    // Repeat with a trailing instruction after draw: a tight limit still cannot
    // distinguish cheapest from dearest.
    pinClock(secondsForTargetSupplyIndex(0n, machine.totalSupply));
    const trailRes = await simulateAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: 200_000,
      trailingTransferTo: trailingDest,
    });

    for (const [label, targetIdx] of [
      ['cheapest+trailing', 0n],
      ['dearest+trailing', 100n],
    ] as const) {
      pinClock(secondsForTargetSupplyIndex(targetIdx, machine.totalSupply));
      const passRes = await simulateAndMeasureDraw(buyerUmi, machine, {
        computeUnitLimit: trailRes.totalCu,
        trailingTransferTo: trailingDest,
      });
      t.is(passRes.drawnItemIndex, Number(targetIdx));
      t.is(passRes.totalCu, trailRes.totalCu, `${label} exact CU`);

      pinClock(secondsForTargetSupplyIndex(targetIdx, machine.totalSupply));
      await t.throwsAsync(
        () =>
          simulateAndMeasureDraw(buyerUmi, machine, {
            computeUnitLimit: trailRes.totalCu - 1,
            trailingTransferTo: trailingDest,
          }),
        undefined,
        `${label} should fail at CU limit ${trailRes.totalCu - 1}`
      );
    }

    // Finally execute a real draw at the exact measured CU limit for the dearest
    // outcome (index 100, master edition) to confirm on-chain state commitment.
    pinClock(secondsForTargetSupplyIndex(100n, machine.totalSupply));
    await sendAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: exactPlainCu,
    });
    t.is(
      await getDrawnItem(machine.sellerUmi, machine.jellybeanMachine, buyer),
      100
    );
  }
);

test.serial(
  'first and last item in a 101-item one-of-one machine use identical compute',
  async (t) => {
    const sellerUmi = await createUmi();
    const items: { asset: PublicKey }[] = [];
    for (let i = 0; i < 101; i++) {
      const asset = await createCoreAsset(sellerUmi);
      items.push({ asset: asset.publicKey });
    }
    const jellybeanMachine = await create(sellerUmi, {
      args: {
        uri: 'https://example.com',
        feeAccounts: [
          { address: sellerUmi.identity.publicKey, basisPoints: 10000 },
        ],
      },
      items,
      startSale: true,
    });
    const machine = { sellerUmi, jellybeanMachine };
    const { buyerUmi } = await fundedBuyer(sellerUmi, 1_000_000_000n);

    pinClock(secondsForTargetSupplyIndex(0n, 101n));
    const resFirst = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resFirst.drawnItemIndex, 0);

    pinClock(secondsForTargetSupplyIndex(100n, 101n));
    const resLast = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resLast.drawnItemIndex, 100);

    t.log(
      `CU (101 1/1s only): idx0 total=${resFirst.totalCu} jb=${resFirst.jellybeanCu} | idx100 total=${resLast.totalCu} jb=${resLast.jellybeanCu}`
    );

    t.is(resFirst.jellybeanCu, resLast.jellybeanCu);
    t.is(resFirst.totalCu, resLast.totalCu);
  }
);

test.serial(
  'mixed machine without print fee uses identical compute across outcomes',
  async (t) => {
    const machine = await createLargeMixedMachine(10, { printFee: undefined });
    const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

    pinClock(secondsForTargetSupplyIndex(0n, machine.totalSupply));
    const resFirst = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resFirst.drawnItemIndex, 0);

    pinClock(secondsForTargetSupplyIndex(10n, machine.totalSupply));
    const resLast = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resLast.drawnItemIndex, 10);

    t.log(
      `CU (mixed 11 items, escrow only): idx0(1/1) total=${resFirst.totalCu} jb=${resFirst.jellybeanCu} | idx10(ed) total=${resLast.totalCu} jb=${resLast.jellybeanCu}`
    );

    t.is(resFirst.jellybeanCu, resLast.jellybeanCu);
    t.is(resFirst.totalCu, resLast.totalCu);
  }
);

test.serial(
  'mixed machine with empty print fee account (print fee = rent floor) uses identical compute across outcomes',
  async (t) => {
    const { floor } = await getRents(await createUmi());
    const machine = await createLargeMixedMachine(10, { printFee: floor });
    const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

    pinClock(secondsForTargetSupplyIndex(0n, machine.totalSupply));
    const res1of1 = await simulateAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: 200_000,
    });
    t.is(res1of1.drawnItemIndex, 0);

    pinClock(secondsForTargetSupplyIndex(10n, machine.totalSupply));
    const resEd = await simulateAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: 200_000,
    });
    t.is(resEd.drawnItemIndex, 10);

    t.log(
      `CU (empty print fee acc, fee=floor): idx0(1/1) total=${res1of1.totalCu} jb=${res1of1.jellybeanCu} | idx10(ed) total=${resEd.totalCu} jb=${resEd.jellybeanCu}`
    );

    t.is(res1of1.jellybeanCu, resEd.jellybeanCu);
    t.is(res1of1.totalCu, resEd.totalCu);
  }
);

test.serial(
  'partially depleted machine with multi-digit edition number uses identical compute across outcomes',
  async (t) => {
    const printFee = 11_000_000n;
    const machine = await createLargeMixedMachine(10, {
      printFee,
      editionMaxSupply: 15,
    });
    const { buyerUmi: helperUmi } = await fundedBuyer(
      machine.sellerUmi,
      5_000_000_000n
    );

    // Deplete a middle 1/1 (idx 5) and draw 10 editions from idx 10 so its next
    // edition number is 2-digit #11.
    let remaining = machine.totalSupply; // 25
    pinClock(secondsForTargetSupplyIndex(5n, remaining));
    await sendAndMeasureDraw(helperUmi, machine);
    remaining -= 1n;

    for (let i = 0; i < 10; i++) {
      // With idx 5 depleted, 9 one-of-ones remain at target indices 0..8;
      // target index 9 lands on the edition at slot 10.
      pinClock(secondsForTargetSupplyIndex(9n, remaining));
      await sendAndMeasureDraw(helperUmi, machine);
      remaining -= 1n;
    }

    const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);
    pinClock(secondsForTargetSupplyIndex(0n, remaining));
    const res1of1 = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(res1of1.drawnItemIndex, 0);
    t.is(res1of1.drawnEditionNumber, 1);

    pinClock(secondsForTargetSupplyIndex(9n, remaining));
    const resEd11 = await simulateAndMeasureDraw(buyerUmi, machine);
    t.is(resEd11.drawnItemIndex, 10);
    t.is(resEd11.drawnEditionNumber, 11);

    t.log(
      `CU (depleted slot + edition #11): idx0/ed1 total=${res1of1.totalCu} jb=${res1of1.jellybeanCu} | idx10/ed11 total=${resEd11.totalCu} jb=${resEd11.jellybeanCu}`
    );

    t.is(res1of1.jellybeanCu, resEd11.jellybeanCu);
    t.is(res1of1.totalCu, resEd11.totalCu);
  }
);

test.serial(
  'max-size 255-item mixed machine uses identical compute across cheapest and dearest outcomes',
  async (t) => {
    const printFee = 11_000_000n;
    const machine = await createLargeMixedMachine(254, { printFee });
    const { buyerUmi } = await fundedBuyer(machine.sellerUmi, 1_000_000_000n);

    pinClock(secondsForTargetSupplyIndex(0n, machine.totalSupply));
    const resFirst = await simulateAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: 200_000,
    });
    t.is(resFirst.drawnItemIndex, 0);

    pinClock(secondsForTargetSupplyIndex(254n, machine.totalSupply));
    const resLast = await simulateAndMeasureDraw(buyerUmi, machine, {
      computeUnitLimit: 200_000,
    });
    t.is(resLast.drawnItemIndex, 254);

    t.log(
      `CU (255-item mixed w/ print fee): idx0(1/1) total=${resFirst.totalCu} jb=${resFirst.jellybeanCu} | idx254(ed) total=${resLast.totalCu} jb=${resLast.jellybeanCu}`
    );

    t.is(resFirst.jellybeanCu, resLast.jellybeanCu);
    t.is(resFirst.totalCu, resLast.totalCu);
  }
);
