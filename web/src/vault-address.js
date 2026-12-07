// Where an owner's vault is, worked out here instead of taken from the RPC server's word.
// Every Iora factory (all generations: the two-vault design and the single vault) deploys the owner's vault itself,
// with the salt sha256(owner as XDR) (contracts/factory and contracts/vault-factory: `with_current_contract(salt)`).
// A contract's address follows from the network, the deploying contract and the salt alone, so the address that
// `vault_of(owner)` may return is known in advance. An answer that differs is not a vault of this factory: a lying or
// broken RPC server, or a poisoned cache. The app must not send that owner's funds there.
import { Address, StrKey, hash, xdr } from "@stellar/stellar-sdk";

/** The address `factory` deploys `owner`'s vault at on the network with `passphrase`. */
export function vaultAddress(factory, owner, passphrase) {
  const salt = hash(new Address(owner).toScVal().toXDR());
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(new TextEncoder().encode(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(factory).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/** Is `vault` the address `factory` deploys `owner`'s vault at? False for anything that cannot be checked. */
export function isVaultOf(factory, owner, vault, passphrase) {
  try {
    return typeof vault === "string" && vault === vaultAddress(factory, owner, passphrase);
  } catch {
    return false;
  }
}
