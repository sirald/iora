# Deployments

Iora runs on the Stellar **testnet** only. There is no mainnet deployment; there will be none before an independent
audit.

Every address below opens on the explorer at `https://stellar.expert/explorer/testnet/contract/<address>`.

## Network

| | Testnet | Mainnet |
|---|---|---|
| Status | Invite-only beta | Not deployed (not before an audit) |
| Network passphrase | `Test SDF Network ; September 2015` | — |
| Soroban RPC (public) | `https://soroban-testnet.stellar.org` | — |
| Horizon (public) | `https://horizon-testnet.stellar.org` | — |
| Explorer | `https://stellar.expert/explorer/testnet` | — |
| Test XLM | Friendbot, or the app's Test funds page | — |

Any Soroban RPC server for the network works; these are the public ones run by the Stellar Development Foundation.
The app and the keeper read through several servers.

## Current contracts (testnet)

| Contract | Source | Address | Deployed |
|---|---|---|---|
| Factory (vault version 14) | `contracts/factory` | `CBGQQWKM4TM5QFRCEJPBLSMXGRWOXUBJQUQ2FKDRBEJZYGV37MM4SB5L` | 27 Nov 2026 |
| Filler (version 3) | `contracts/filler` | `CDNRQ6OE4ESRTA4EYYF2JEUPOTPFET4WYRMVEDZLBITW5H57LRFKHXFR` | 18 Dec 2026 (release v0.1.0) |
| Mover | `contracts/mover` | `CAH2LZA7HE254ND5E6Y5PCXBZMZW3ILAWDYTMLNYCY674TRKEVE6AAZI` | 27 Nov 2026 |
| USDC exchange (testnet only) | `contracts/usdc-exchange` | `CARNY3MIP5MWSTM5IMQCDDQGNNMUR5UR5VZRGBXSC6NQCV74KWFAAKTT` | 27 Nov 2026 |
| Blend oracle adapter | `contracts/blend-oracle` | `CCSZNMAXTNMIZNGDBLIZYKLOZG3LYKSIXCYC7GKWLOBLSMUPX7MKPHDF` | 26 Nov 2026 |
| Batch (the keeper's batched fills) | `contracts/batch` | `CC4XOTC5SYPKNG5Q3AB3VCDVPXJMKGLTIRPDMKQSAG32HHVTFY476RTF` | 22 Nov 2026 |

Vaults are not listed: each owner's vault is deployed by the factory (`vault_of(owner)` returns it), and every vault
runs the code hash the factory was created with.

## Contracts Iora uses but did not write

| What | Address |
|---|---|
| Blend v2 pool (Iora's own testnet pool, deployed from Blend's pool factory) | `CANUGJL73FGXXDE7BVVUCIPM2ETOO2UARG4B3Q2TJKI4FADWJAMLIKXV` |
| Blend pool factory (testnet) | `CACDMA5FBZQOPG4DEKPYMSKR47VO7337HGLC4TSCQ3EEAIIR7ETF5D5D` |
| Reflector oracle (behind the oracle adapter) | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` |
| USDC (Circle's testnet USDC) | token `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| XLM (native asset contract) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

## Does the code on chain match this repository?

The record of what runs on chain is [`deployments.json`](deployments.json): one entry per network, contract and
address, with the wasm hash on chain and the commit that builds it (`null` while none is known). The table below is
written from it, and the release workflow checks that it still shows every recorded hash and address.
`scripts/check-deployments.mjs` compares a build with that record file by file: the hash of `iora_filler.wasm` is
compared only with the filler's record on that network, so a hash that appears only in the "built from this
repository" column, or belongs to another contract, never passes. Only **current** records count: when an address is
replaced its record stays, marked `retired`, and its hash no longer passes. A file is **same** only when every current
address of that file on that network runs exactly the build's hash; otherwise it is **differs** (naming the address),
**not recorded** (the earlier two-vault design) or **unknown** (no current record). The record itself is checked first
(hash and address format, one current record per network, file and address; the vault, which has no address of its
own, names the factory that deploys it), and the document must show each current hash and address in a table row of
that contract, not just anywhere.

```bash
bash scripts/test.sh                       # build (writes wasm/BUILD-MANIFEST.txt) and test
node scripts/check-deployments.mjs         # the build against the testnet record
bash scripts/verify-onchain.sh             # read-only: what each recorded address runs now, against the record
```

The wasm hash on chain was compared with a build of this repository (`bash scripts/test.sh`, Stellar CLI 30.0.1,
rustc 1.99.1, the toolchain pinned in `rust-toolchain.toml`) on 7 December 2026.

| Contract | Hash on chain | Built from this repository | |
|---|---|---|---|
| Vault (deployed by the factory) | `d5932d9b33db89a9035abcd80f29e14ca12d724d241fc02263ee81b122e69b1c` | `d5932d9b33db89a9035abcd80f29e14ca12d724d241fc02263ee81b122e69b1c` | same |
| Factory | `dccbd49e702166fbc831e0b1618655fa316f81942bcc9987f37f2576646844a3` | `dccbd49e702166fbc831e0b1618655fa316f81942bcc9987f37f2576646844a3` | same |
| Mover | `eb5a34b6faf905a6c3cd26a55796d9d7a3b7b8abd2328ee42dda77b89873ed77` | `eb5a34b6faf905a6c3cd26a55796d9d7a3b7b8abd2328ee42dda77b89873ed77` | same |
| USDC exchange | `ba2342f5a497309d07a40077b70ac928e7365c4b67ad09204b8c3faa8f0fb840` | `ba2342f5a497309d07a40077b70ac928e7365c4b67ad09204b8c3faa8f0fb840` | same |
| Blend oracle adapter | `c9f435fb2bcc33676fcf2abc0e59e27217ceb607ca1873aef27390298a712f5a` | `c9f435fb2bcc33676fcf2abc0e59e27217ceb607ca1873aef27390298a712f5a` | same |
| Batch | `d66e32d0d03b3e75c4c1299ab5d3150bec568b349d0537580ad5c4e214ac42d5` | `e452fb1cf63709fe781272f60f347d3f7f12455988a8919dccd0752a0212400f` | same source, older SDK |
| Filler | `b6a5f0fcedf839e7fe67d143c337e418d9030a684a1c31550b6840895bce22e8` | `b6a5f0fcedf839e7fe67d143c337e418d9030a684a1c31550b6840895bce22e8` | same (redeployed 18 Dec 2026) |

Why the batch hash differs from today's build: the batch was deployed on 22 November 2026, before the contracts moved
from soroban-sdk 23.5.3 to 30.0.0 (27 November), and its source has not changed since. Building the 22 November
commit with its own lockfile (soroban-sdk 23.5.3) and Stellar CLI 28.1.0 gives exactly the hash on chain
(checked 8 December 2026).

The filler was redeployed on 18 December 2026 from release v0.1.0: the address is now `CDNRQ6OE4ESRTA4EYYF2JEUPOTPFET4WYRMVEDZLBITW5H57LRFKHXFR`, running the attested
release file. The earlier filler `CA4QUID65J4PINAJSYTQ7O4GUO2WDKVAMDPCOOEAFOTR6GWLXYGS4A7X` (hash `21cf0095…`) is retired but stays on chain
and still works, so a rollback needs no transaction.

Why the earlier filler differed: it was deployed on 24 November 2026, built with soroban-sdk 23.5.3. On 27 November the
contracts moved to soroban-sdk 30.0.0 (API changes only, no change in the filler's logic), which changes the compiled
bytes. Unlike the batch, rebuilding the 24 and 25 November commits with their own lockfile and Stellar CLI 28.1.0 does
not give the hash on chain either (it gives `658561fe…`), so the deployed filler cannot be matched to a commit of this
repository. Its own metadata (`stellar contract info meta`) says soroban-sdk 23.5.3 and Stellar CLI 30.0.1; building
the 24 and 25 November commits of the development repository with those (checked 18 December 2026) gives
`366fcb71…`, not the hash on chain either. That is why it was redeployed from a release.

### Redeploying the filler from a release

The filler has no owner, settings or storage, and vaults take it as an argument of `fill_via`: nothing on chain points
at it. Only the keeper (`testnet/filler.env`, unless its own `.env` sets `FILLER`), the app (`VITE_FILLER`, from
`testnet/filler.env` at build time) and these documents name it.

1. Tag a release (`vX.Y.Z`). The release workflow builds `iora_filler.wasm` from the tag on GitHub, attests it and
   publishes it with its hash.
2. `bash scripts/redeploy-filler.sh vX.Y.Z --dry-run`: downloads the release file, verifies its attestation, that its
   hash is the manifest's and that the manifest's commit is the tag's. Without `--dry-run` it then deploys exactly that
   file, checks the new address's hash and `version()`, writes `testnet/filler.env` (`FILLER`, `FILLER_PREV`) and
   records the deployment (`scripts/record-deployment.mjs`: the old address becomes `retired`, the new one
   `current` with `source_commit` = the tag's commit).
3. Update the tables of this document and the README (`node scripts/check-deployments.mjs --doc docs/DEPLOYMENTS.md`
   fails until they show the new hash and address).
4. Point the keeper (`bash scripts/server.sh push keeper`) and the app (`bash scripts/deploy-web.sh`) at it.
5. `bash scripts/verify-onchain.sh` must report **same** for every current address.

Rolling back: the old filler stays on chain and keeps working. Put `FILLER_PREV` back as `FILLER` in
`testnet/filler.env`, record it (`node scripts/record-deployment.mjs ... --address <old> --replaces <new>` with the old
hash), push the keeper and deploy the app again.

## Earlier versions

Factories of vault versions 8 to 13 are still on testnet and their vaults keep working under their own rules (vaults
cannot be upgraded). The keeper still fills them, and the app offers owners a one-signature move to the current
factory through the mover. `contracts/order-vault` and `contracts/vault-factory` are the earlier two-vault design;
they are still deployed but not used for new vaults.
