import { secp256k1 } from '@noble/curves/secp256k1';
import { describe, expect, it, vi } from 'vitest';
import type { SignRequest } from '@mandate/signer-contract';
import { RemoteKs256Signer } from '../src/signer/remote-ks256-signer.js';
import { base64ToBytes } from '../src/bytes.js';
import {
	generateDelegatedPublicKeyCbor,
	generateTestKs256Root,
	recoverOnchainSignerAddress,
	TEST_LOG_ID
} from './test-helpers.js';
import { keccak_256 } from '@noble/hashes/sha3';

function signRecoverableLowS(hash: Uint8Array, privateKey: Uint8Array): Uint8Array {
	const sigObj = secp256k1.sign(hash, privateKey, { lowS: true });
	const out = new Uint8Array(65);
	out.set(sigObj.toCompactRawBytes(), 0);
	out[64] = sigObj.recovery ?? 0;
	return out;
}

describe('RemoteKs256Signer', () => {
	it('POSTs ADR-0003 SignRequest with bearer auth', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		let capturedInit: RequestInit | undefined;

		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			capturedInit = init;
			const body = JSON.parse(String(init?.body)) as SignRequest;
			const sigStructure = base64ToBytes(body.sigStructure);
			const hash = keccak_256(sigStructure);
			const privateKey = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
			const signature = signRecoverableLowS(hash, privateKey);
			return new Response(
				JSON.stringify({
					signature: Buffer.from(signature).toString('base64')
				}),
				{ status: 200 }
			);
		});

		const signer = new RemoteKs256Signer(
			{
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl: 'https://signer.example/v1/sign',
				keyRef: 'test-key-ref'
			},
			'bearer-token-123',
			fetchImpl
		);

		await signer.buildCertificate({
			logIdHex32: TEST_LOG_ID,
			mmrStart: 1n,
			mmrEnd: 2n,
			delegatedPublicKeyCbor,
			ttlSeconds: 3600
		});

		expect(capturedInit?.method).toBe('POST');
		const headers = capturedInit?.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer bearer-token-123');
		const body = JSON.parse(String(capturedInit?.body)) as SignRequest;
		expect(body.logId).toBe(TEST_LOG_ID);
		expect(body.keyRef).toBe('test-key-ref');
		expect(body.rootSignerAddress).toBe(root.rootSignerAddress);
		expect(body.sigStructure.length).toBeGreaterThan(0);
	});

	it('signOnchainDelegation POSTs the on-chain Sig_structure and returns the signature', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		let capturedInit: RequestInit | undefined;
		let capturedUrl = '';
		const privateKey = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			capturedUrl = String(input);
			capturedInit = init;
			const body = JSON.parse(String(init?.body)) as SignRequest;
			const signature = signRecoverableLowS(
				keccak_256(base64ToBytes(body.sigStructure)),
				privateKey
			);
			return new Response(
				JSON.stringify({ signature: Buffer.from(signature).toString('base64') }),
				{
					status: 200
				}
			);
		});
		const signer = new RemoteKs256Signer(
			{
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl: 'https://signer.example/v1/sign',
				keyRef: 'test-key-ref'
			},
			'bearer-token-123',
			fetchImpl
		);

		const signature = await signer.signOnchainDelegation({
			logIdHex32: TEST_LOG_ID,
			mmrStart: 1n,
			mmrEnd: 2n,
			delegatedPublicKeyCbor
		});

		expect(capturedUrl).toBe('https://signer.example/v1/sign');
		expect(capturedInit?.method).toBe('POST');
		expect((capturedInit?.headers as Record<string, string>).Authorization).toBe(
			'Bearer bearer-token-123'
		);
		const body = JSON.parse(String(capturedInit?.body)) as SignRequest;
		expect(body.logId).toBe(TEST_LOG_ID);
		expect(body.keyRef).toBe('test-key-ref');
		expect(body.rootSignerAddress).toBe(root.rootSignerAddress);
		expect(signature).toHaveLength(65);
		// The posted bytes are the on-chain Sig_structure, not the certificate's.
		expect(
			recoverOnchainSignerAddress(Buffer.from(signature).toString('base64'), {
				logIdHex: TEST_LOG_ID,
				mmrStart: 1n,
				mmrEnd: 2n,
				delegatedPublicKeyCbor
			})
		).toBe(root.rootSignerAddress);
	});

	it('default fetchImpl routes to the global fetch (no injected impl)', async () => {
		// FOR-311 regression: the deployed agent constructs the signer WITHOUT an
		// injected fetchImpl, so the default is used and called as `this.fetchImpl`.
		// The default must delegate to the free global `fetch` (not be the bare
		// global reference), or the Workers runtime throws "Illegal invocation".
		// This exercises the default path end to end against a stubbed global fetch.
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();

		const globalFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as SignRequest;
			const sigStructure = base64ToBytes(body.sigStructure);
			const hash = keccak_256(sigStructure);
			const privateKey = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
			const signature = signRecoverableLowS(hash, privateKey);
			return new Response(
				JSON.stringify({ signature: Buffer.from(signature).toString('base64') }),
				{ status: 200 }
			);
		});
		vi.stubGlobal('fetch', globalFetch);
		try {
			// No fetchImpl argument → default wrapper.
			const signer = new RemoteKs256Signer(
				{
					alg: 'KS256',
					rootSignerAddress: root.rootSignerAddress,
					kind: 'remote',
					signerUrl: 'https://signer.example/v1/sign',
					keyRef: 'test-key-ref'
				},
				'bearer-token-123'
			);
			await signer.buildCertificate({
				logIdHex32: TEST_LOG_ID,
				mmrStart: 1n,
				mmrEnd: 2n,
				delegatedPublicKeyCbor,
				ttlSeconds: 3600
			});
			expect(globalFetch).toHaveBeenCalledOnce();
			expect(globalFetch.mock.calls[0][0]).toBe('https://signer.example/v1/sign');
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('uses bearerEnvKey env value instead of mandate token', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		let capturedInit: RequestInit | undefined;

		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			capturedInit = init;
			const body = JSON.parse(String(init?.body)) as SignRequest;
			const sigStructure = base64ToBytes(body.sigStructure);
			const hash = keccak_256(sigStructure);
			const privateKey = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
			const signature = signRecoverableLowS(hash, privateKey);
			return new Response(
				JSON.stringify({
					signature: Buffer.from(signature).toString('base64')
				}),
				{ status: 200 }
			);
		});

		const signer = new RemoteKs256Signer(
			{
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl: 'https://user-signer.example/v1/sign',
				keyRef: 'user-key-ref',
				bearerEnvKey: 'USER_SIGNER_BEARER'
			},
			'mandate-token-should-not-be-used',
			fetchImpl,
			{ USER_SIGNER_BEARER: 'user-bearer-token' }
		);

		await signer.buildCertificate({
			logIdHex32: TEST_LOG_ID,
			mmrStart: 1n,
			mmrEnd: 2n,
			delegatedPublicKeyCbor,
			ttlSeconds: 3600
		});

		const headers = capturedInit?.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer user-bearer-token');
	});

	it('fails closed when bearerEnvKey is set but env value is empty', () => {
		expect(
			() =>
				new RemoteKs256Signer(
					{
						alg: 'KS256',
						rootSignerAddress: '0x0000000000000000000000000000000000000001',
						kind: 'remote',
						signerUrl: 'https://user-signer.example/v1/sign',
						keyRef: 'user-key-ref',
						bearerEnvKey: 'USER_SIGNER_BEARER'
					},
					'mandate-token',
					undefined,
					{}
				)
		).toThrow('remote bearer env USER_SIGNER_BEARER is required but empty');
	});
});
