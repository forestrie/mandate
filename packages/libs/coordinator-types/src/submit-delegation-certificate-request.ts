/** JSON body for POST /api/delegations/certificate. */
export interface SubmitDelegationCertificateRequest {
	logId: string;
	/** Range start (inclusive). Canonical decimal uint64 string; parse with `parseDecimalUint64`. */
	mmrStart: string;
	/** Range end (inclusive). Canonical decimal uint64 string; parse with `parseDecimalUint64`. */
	mmrEnd: string;
	/** Base64-encoded delegated public key CBOR bytes */
	delegatedPublicKey: string;
	/** Base64-encoded delegation certificate |certificate| COSE Sign1 bytes */
	certificate: string;
	/**
	 * Base64 65-byte on-chain delegation proof `r‖s‖v` over the same window and
	 * delegated key. Required for advance certificates; verified when present.
	 */
	onchainSignature?: string;
	issuedAt: number;
	expiresAt: number;
}
