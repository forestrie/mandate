import {
	decodeDelegatedCoseKeyFromBytes,
	parseDelegatedCoseKeyFromPayload,
	type OnchainDelegationInput
} from '@forestrie/delegation-cose';
import type { OnchainDelegationRequest } from './onchain-delegation-request.js';

/** Map a signer request onto the library's on-chain Sig_structure input. */
export function onchainDelegationInputFor(
	request: OnchainDelegationRequest
): OnchainDelegationInput {
	const delegated = parseDelegatedCoseKeyFromPayload(
		decodeDelegatedCoseKeyFromBytes(request.delegatedPublicKeyCbor)
	);
	return {
		logIdHex: request.logIdHex32,
		mmrStart: request.mmrStart,
		mmrEnd: request.mmrEnd,
		delegatedKeyX: delegated.x,
		delegatedKeyY: delegated.y
	};
}
