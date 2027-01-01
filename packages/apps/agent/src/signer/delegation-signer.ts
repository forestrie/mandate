import type { DelegationInput } from '@forestrie/delegation-cose';
import type { OnchainDelegationRequest } from './onchain-delegation-request.js';

/** Signs delegation certificates for a configured operator forest root. */
export interface DelegationSigner {
	buildCertificate(input: DelegationInput): Promise<Uint8Array>;
	/**
	 * Sign the on-chain delegation proof: the root signs keccak256 of the
	 * KS256 Sig_structure; returns 65-byte r‖s‖v (v = recovery id 0/1, low-s).
	 */
	signOnchainDelegation(request: OnchainDelegationRequest): Promise<Uint8Array>;
}
