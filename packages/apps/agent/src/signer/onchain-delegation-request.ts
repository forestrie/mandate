/**
 * Scope of an on-chain delegation proof: the same log, window and delegated
 * key the certificate covers. The coordinator verifies the proof for advance
 * certificates (canopy delegation coordinator, `onchainSignature`).
 */
export interface OnchainDelegationRequest {
	logIdHex32: string;
	mmrStart: bigint;
	mmrEnd: bigint;
	/** Standalone CBOR COSE_Key of the delegated P-256 key. */
	delegatedPublicKeyCbor: Uint8Array;
}
