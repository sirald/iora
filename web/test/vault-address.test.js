import { test } from "node:test";
import assert from "node:assert/strict";
import { Networks } from "@stellar/stellar-sdk";
import { vaultAddress, isVaultOf } from "../src/vault-address.js";

const T = Networks.TESTNET;
// Real vaults on testnet (factory, owner, vault): the newest factory, and the oldest and a later generation of the
// two-vault design. All of them were opened by their factory's create_vault.
const REAL = [
  ["CBGQQWKM4TM5QFRCEJPBLSMXGRWOXUBJQUQ2FKDRBEJZYGV37MM4SB5L", "GBZL5INU33ZQK44Z3QTUCOTIA5TW7VXICOVH2D6ZHMEY3H434JGOHGZZ", "CD3BNVEKMP5QKK3VELMZONUZDOT7O73MAF2SCMNDM6BP27WNWWZHQDAE"],
  ["CCBQQGTXFCNTOG3CHHSGD5FE2RDZCRJ7VNNSPHEPJWVFKSLANQXM7ROF", "GANRIJWD3BXARMDLRHXIO2VYVDIN6OMBN2N7OJPXWUAHEYJDPENIDSEE", "CD7FR6UF5ZGHSRBUMW3QTOELCAKENBCUETQU2BYZFFUDJ5S2VVWI4QSH"],
  ["CBF5REMJGSXJOTZNWTOCIX4SGOQ2UUL6P7WCDOKON2RQ4MWLEXUEYOFO", "GALJTDLCNLPSEXRKGRC2ZLY7WYZISOSNUOBVXSU2FX5X3D5DMWZ3HUWT", "CCBKW6URE3TSHRO7N4QRME7RK3UHBWJ4JAJQIE4UHOPPTDILTJSJYMJR"],
  ["CBF5REMJGSXJOTZNWTOCIX4SGOQ2UUL6P7WCDOKON2RQ4MWLEXUEYOFO", "GANRIJWD3BXARMDLRHXIO2VYVDIN6OMBN2N7OJPXWUAHEYJDPENIDSEE", "CDNF72ELW3O4U34MQKMIFYARJ773IZ4R3SIHXKE63FTUXQLJHQU4XDPU"],
];

test("the vault address follows from the factory and the owner, in every generation", () => {
  for (const [factory, owner, vault] of REAL) {
    assert.equal(vaultAddress(factory, owner, T), vault);
    assert.equal(isVaultOf(factory, owner, vault, T), true);
  }
});

test("any other answer to vault_of is refused", () => {
  const [factory, owner, vault] = REAL[0];
  const other = REAL[1][2];
  assert.equal(isVaultOf(factory, owner, other, T), false); // a real contract, but not this owner's vault here
  assert.equal(isVaultOf(factory, REAL[1][1], vault, T), false); // the vault of someone else
  assert.equal(isVaultOf(REAL[1][0], owner, vault, T), false); // the same owner in another factory
  assert.equal(isVaultOf(factory, owner, vault, Networks.PUBLIC), false); // another network
  for (const bad of [null, undefined, "", 42, `${vault} `, vault.toLowerCase(), '<img src=x onerror="x">']) assert.equal(isVaultOf(factory, owner, bad, T), false);
  assert.equal(isVaultOf("not an address", owner, vault, T), false);
});
