// A fill whose transaction got in but whose answer was lost (the RPC failed after taking it): before it sends again,
// the keeper looks the transaction up by its hash (keeper.js submit / sendAndFollow / lookupTx). The real keeper.js
// against the fake network on 127.0.0.1 (testing/fake-net.js, run by testing/run-keeper.js); nothing leaves the machine.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { txHash } from "../lib.js";
import { FAKE_PASSPHRASE, startFakeNet } from "../testing/fake-net.js";
import { marketOf, removeTemps, runKeeper } from "../testing/run-keeper.js";

after(removeTemps);

describe("a sent fill whose answer is lost", () => {
  test("txHash: the 64 hex characters the network knows a transaction by (tx.hash() is a Uint8Array in SDK 17)", () => {
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: FAKE_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
      .setTimeout(30)
      .build();
    assert.match(txHash(tx), /^[0-9a-f]{64}$/);
    assert.equal(txHash(tx), [...tx.hash()].map((b) => b.toString(16).padStart(2, "0")).join(""));
  });

  test("the keeper finds it on chain by its hash and does not send it again", async () => {
    const market = marketOf({ sendLost: 1 }); // the first transaction gets in, but the RPC answers HTTP 503
    const net = await startFakeNet({ ledgerMs: 300, market });
    try {
      const r = await runKeeper(net, market);
      assert.equal(r.code, 0, r.out);
      assert.equal(net.state.sent.length, 1, `sent once, not twice:\n${r.out}`);
      assert.equal(net.state.orders[0].status, "Filled");
      const filled = r.out.match(/FILLED .* 100\.0000 USDC -> 1000\.0000 XLM .*tx=(\S+)/);
      assert.ok(filled, r.out);
      assert.match(filled[1], /^[0-9a-f]{64}$/, "the hash the network knows the transaction by: 64 hex characters");
      assert.equal(filled[1], net.state.sent[0].hash);
      assert.doesNotMatch(r.out, /failed ON CHAIN|could not be sent/);
      assert.match(r.out, /round 1: 1 vaults, 1 open orders, 1 fills/);
    } finally {
      await net.close();
    }
  });
});
