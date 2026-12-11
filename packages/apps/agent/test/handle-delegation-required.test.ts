import { describe, expect, it, vi } from 'vitest';
import {
	ADVANCE_HORIZON_SPAN,
	ADVANCE_MMR_START,
	handleDelegationRequired,
	REQUEST_KEY_RESERVATION_TTL_SECONDS
} from '../src/handle-delegation-required.js';
import { parseDelegationCertificate } from '@forestrie/delegation-cose';
import { UINT64_MAX } from '../src/delegation/signed-window.js';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { base64ToBytes, bytesToBase64 } from '../src/bytes.js';
import { MemorySeenStore } from '../src/dedup/seen-store.js';
import { KeyRegistry } from '../src/signer/key-registry.js';
import type { JwksResolver } from '../src/webhook/jwks-resolver.js';
import {
	assertCertificateVerifies,
	buildDelegationRequiredEvent,
	generateDelegatedPublicKeyCbor,
	generateTestKs256Root,
	generateWebhookSigningKeyPair,
	assertOnchainSignatureVerifies,
	signWebhookBody,
	TEST_LOG_ID
} from './test-helpers.js';

const COORDINATOR_ORIGIN = 'http://coordinator.test';
const NOW = 1_700_000_000;
const TEST_AGENT_DEPS = {
	coordinatorUpstreamUrl: COORDINATOR_ORIGIN,
	coordinatorAppToken: 'test-token',
	mandateSignerToken: 'test-signer-token'
} as const;

function createJwksResolver(
	publicJwk: Awaited<ReturnType<typeof generateWebhookSigningKeyPair>>['publicJwk']
): JwksResolver {
	return {
		async resolveVerificationKeys() {
			return [publicJwk];
		},
		invalidate() {}
	};
}

function operatorKeysJson(root: Awaited<ReturnType<typeof generateTestKs256Root>>): string {
	return JSON.stringify({
		[TEST_LOG_ID]: {
			alg: 'KS256',
			rootSignerAddress: root.rootSignerAddress,
			kind: 'local',
			privateKeyHex: root.privateKeyHex
		}
	});
}

async function signedWebhookRequest(opts: {
	eventBody: string;
	privateKey: CryptoKey;
	timestamp?: string;
}): Promise<Request> {
	const timestamp = opts.timestamp ?? String(NOW);
	const signature = await signWebhookBody(opts.privateKey, timestamp, opts.eventBody);
	return new Request('http://agent.test/webhooks/delegation-required', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'X-Forestrie-Webhook-Timestamp': timestamp,
			'X-Forestrie-Webhook-Signature': signature
		},
		body: opts.eventBody
	});
}

describe('handleDelegationRequired', () => {
	it('verifies webhook, signs material, submits to coordinator, and dedups replay', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		let submittedCertificate = '';

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/api/delegations/certificate')) {
				const body = JSON.parse(String(init?.body)) as { certificate: string };
				submittedCertificate = body.certificate;
				await assertCertificateVerifies(body.certificate, root.rootSignerAddressBytes);
				return new Response(JSON.stringify({ ok: true, certificateKey: 'ck' }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey: 'golden-request-key'
		});
		const eventBody = JSON.stringify(event);
		const request = await signedWebhookRequest({ eventBody, privateKey });

		const response = await handleDelegationRequired(request, {
			jwksResolver: createJwksResolver(publicJwk),
			keyRegistry: new KeyRegistry(operatorKeysJson(root)),
			seenStore,
			...TEST_AGENT_DEPS,
			fetchImpl,
			nowSeconds: NOW
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(submittedCertificate).toBeTruthy();
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		const replay = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);
		expect(replay.status).toBe(200);
		expect(await replay.json()).toEqual({ ok: true, duplicate: true });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('reserves requestKey before coordinator submit', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		let reservedBeforeSubmit = false;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith('/api/delegations/certificate')) {
				reservedBeforeSubmit = await seenStore.has('reserve-key');
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey: 'reserve-key'
		});
		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(200);
		expect(reservedBeforeSubmit).toBe(true);
		expect(REQUEST_KEY_RESERVATION_TTL_SECONDS).toBe(120);
	});

	it('rejects invalid webhook signature', async () => {
		const root = await generateTestKs256Root();
		const { publicJwk } = await generateWebhookSigningKeyPair();
		const eventBody = JSON.stringify(
			buildDelegationRequiredEvent({
				root,
				delegatedPublicKeyCbor: await generateDelegatedPublicKeyCbor()
			})
		);

		const response = await handleDelegationRequired(
			new Request('http://agent.test/webhooks/delegation-required', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Forestrie-Webhook-Timestamp': String(NOW),
					'X-Forestrie-Webhook-Signature': 'invalid'
				},
				body: eventBody
			}),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(401);
	});

	it('rejects stale webhook timestamp', async () => {
		const root = await generateTestKs256Root();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const eventBody = JSON.stringify(
			buildDelegationRequiredEvent({
				root,
				delegatedPublicKeyCbor: await generateDelegatedPublicKeyCbor()
			})
		);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({
				eventBody,
				privateKey,
				timestamp: String(NOW - 10_000)
			}),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(401);
	});

	it('rejects unknown logId and clears requestKey reservation', async () => {
		const root = await generateTestKs256Root();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor: await generateDelegatedPublicKeyCbor(),
			requestKey: 'unknown-log-reservation-key'
		});
		event.logId = 'ffffffffffffffffffffffffffffffff';
		const eventBody = JSON.stringify(event);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore,
				...TEST_AGENT_DEPS,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(404);
		expect(await seenStore.has('unknown-log-reservation-key')).toBe(false);
	});

	it('acknowledges a Safe 1x1 interactive root without retrying (200 + ok:false)', async () => {
		// plan-2607-03 R1: the coordinator retries every non-2xx through the
		// full ladder, and an interactive root will NEVER sign via webhook —
		// the delivery is acknowledged, the demand stays in the pending queue.
		const root = await generateTestKs256Root();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor: await generateDelegatedPublicKeyCbor(),
			requestKey: 'interactive-root-request-key'
		});
		const eventBody = JSON.stringify(event);
		const interactiveKeys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'interactive'
			}
		});

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(interactiveKeys),
				seenStore,
				...TEST_AGENT_DEPS,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { ok: boolean; error: string };
		expect(body.ok).toBe(false);
		expect(body.error).toContain('signs in the console');
		expect(await seenStore.has('interactive-root-request-key')).toBe(false);
	});

	it('rejects unsupported event type', async () => {
		const root = await generateTestKs256Root();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const event = {
			...buildDelegationRequiredEvent({
				root,
				delegatedPublicKeyCbor: await generateDelegatedPublicKeyCbor()
			}),
			type: 'delegation.other'
		};
		const eventBody = JSON.stringify(event);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				nowSeconds: NOW
			}
		);
		expect(response.status).toBe(400);
	});

	it('returns generic 502 when remote signer fails and clears requestKey reservation', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const signerUrl = 'http://signer.test/v1/sign';
		const requestKey = 'remote-signer-fail-key';

		const remoteOperatorKeys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl,
				keyRef: 'remote-key-ref'
			}
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === signerUrl) {
				return new Response('internal signer secret detail', { status: 500 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey
		});
		const eventBody = JSON.stringify(event);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(remoteOperatorKeys),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		const body = (await response.json()) as { ok?: boolean; error?: string };
		expect(body).toEqual({ ok: false, error: 'delegation signing failed' });
		expect(JSON.stringify(body)).not.toContain('secret');
		expect(await seenStore.has(requestKey)).toBe(false);
	});

	it('T-207-1: routes Mode B log to user signer bearer and Mode C log to mandate token', async () => {
		const rootModeC = await generateTestKs256Root();
		const rootModeB = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const modeCLogId = TEST_LOG_ID;
		const modeBLogId = 'a1b2c3d4e5f678901234567890abcdef0';
		const mandateSignerUrl = 'http://mandate-signer.test/v1/sign';
		const userSignerUrl = 'http://user-signer.test/v1/sign';

		const operatorKeys = JSON.stringify({
			[modeCLogId]: {
				alg: 'KS256',
				rootSignerAddress: rootModeC.rootSignerAddress,
				kind: 'remote',
				signerUrl: mandateSignerUrl,
				keyRef: 'mode-c-key-ref'
			},
			[modeBLogId]: {
				alg: 'KS256',
				rootSignerAddress: rootModeB.rootSignerAddress,
				kind: 'remote',
				signerUrl: userSignerUrl,
				keyRef: 'mode-b-key-ref',
				bearerEnvKey: 'USER_SIGNER_BEARER'
			}
		});

		const authHeaders: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === mandateSignerUrl || url === userSignerUrl) {
				const headers = init?.headers as Record<string, string>;
				authHeaders.push(headers.Authorization);
				return new Response('signer unavailable', { status: 500 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		for (const [logId, root] of [
			[modeCLogId, rootModeC],
			[modeBLogId, rootModeB]
		] as const) {
			const event = buildDelegationRequiredEvent({
				root,
				delegatedPublicKeyCbor,
				logId,
				requestKey: `routing-${logId}`
			});
			const response = await handleDelegationRequired(
				await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
				{
					jwksResolver: createJwksResolver(publicJwk),
					keyRegistry: new KeyRegistry(operatorKeys),
					seenStore: new MemorySeenStore(),
					...TEST_AGENT_DEPS,
					fetchImpl,
					remoteBearerEnv: { USER_SIGNER_BEARER: 'user-bearer-token' },
					nowSeconds: NOW
				}
			);
			expect(response.status).toBe(502);
		}

		expect(authHeaders).toEqual(['Bearer test-signer-token', 'Bearer user-bearer-token']);
	});

	it('returns 502 when bearerEnvKey is configured but env value is empty', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const requestKey = 'empty-user-bearer-key';

		const operatorKeys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl: 'http://user-signer.test/v1/sign',
				keyRef: 'mode-b-key-ref',
				bearerEnvKey: 'USER_SIGNER_BEARER'
			}
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey
		});

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeys),
				seenStore,
				...TEST_AGENT_DEPS,
				remoteBearerEnv: {},
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		expect(await seenStore.has(requestKey)).toBe(false);
	});

	it('returns 502 when user signer fetch aborts and clears requestKey reservation', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const signerUrl = 'http://user-signer.test/v1/sign';
		const requestKey = 'remote-signer-timeout-key';

		const operatorKeys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl,
				keyRef: 'mode-b-key-ref',
				bearerEnvKey: 'USER_SIGNER_BEARER'
			}
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === signerUrl) {
				throw new DOMException('The operation was aborted', 'AbortError');
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey
		});

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeys),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				remoteBearerEnv: { USER_SIGNER_BEARER: 'user-bearer-token' },
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ ok: false, error: 'delegation signing failed' });
		expect(await seenStore.has(requestKey)).toBe(false);
	});

	it('returns 502 when coordinator rejects certificate submit and clears requestKey reservation', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const requestKey = 'coordinator-reject-key';

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith('/api/delegations/certificate')) {
				return new Response('coordinator secret detail', { status: 400 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey
		});

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		const body = (await response.json()) as { ok?: boolean; error?: string };
		expect(body.error).toMatch(/^certificate submit failed: 400$/);
		expect(JSON.stringify(body)).not.toContain('secret');
		expect(await seenStore.has(requestKey)).toBe(false);
	});

	it('returns generic 502 when remote signer returns 401 and clears requestKey reservation', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const signerUrl = 'http://user-signer.test/v1/sign';
		const requestKey = 'remote-signer-401-key';

		const operatorKeys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl,
				keyRef: 'mode-b-key-ref',
				bearerEnvKey: 'USER_SIGNER_BEARER'
			}
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === signerUrl) {
				return new Response('unauthorized', { status: 401 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey
		});

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeys),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				remoteBearerEnv: { USER_SIGNER_BEARER: 'user-bearer-token' },
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		const body = (await response.json()) as { ok?: boolean; error?: string };
		expect(body).toEqual({ ok: false, error: 'delegation signing failed' });
		expect(await seenStore.has(requestKey)).toBe(false);
	});
});

describe('on-chain delegation signature', () => {
	// The coordinator 400s an advance certificate without onchainSignature and
	// verifies it whenever present, so every submit must carry one that
	// recovers to the root signer over the SAME window as the certificate.
	it.each([
		{
			name: 'windowed demand',
			remote: false,
			windowed: true,
			start: '0',
			end: String(8n + ADVANCE_HORIZON_SPAN)
		},
		{
			name: 'window-less (advance) demand',
			remote: false,
			windowed: false,
			start: String(ADVANCE_MMR_START),
			end: String(ADVANCE_HORIZON_SPAN)
		},
		{
			name: 'remote signer',
			remote: true,
			windowed: true,
			start: '0',
			end: String(8n + ADVANCE_HORIZON_SPAN)
		}
	])('submits a verifying onchainSignature: $name', async ({ remote, windowed, start, end }) => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();

		let submitted: { onchainSignature?: string; mmrStart?: string; mmrEnd?: string } = {};
		const signerUrl = 'http://signer.test/v1/sign';
		const privateKeyBytes = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === signerUrl) {
				const { sigStructure } = JSON.parse(String(init?.body)) as { sigStructure: string };
				const sig = secp256k1.sign(keccak_256(base64ToBytes(sigStructure)), privateKeyBytes, {
					lowS: true
				});
				const out = new Uint8Array(65);
				out.set(sig.toCompactRawBytes(), 0);
				out[64] = sig.recovery ?? 0;
				return new Response(JSON.stringify({ signature: bytesToBase64(out) }), { status: 200 });
			}
			submitted = JSON.parse(String(init?.body));
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const keys = remote
			? JSON.stringify({
					[TEST_LOG_ID]: {
						alg: 'KS256',
						rootSignerAddress: root.rootSignerAddress,
						kind: 'remote',
						signerUrl,
						keyRef: 'remote-key-ref'
					}
				})
			: operatorKeysJson(root);

		const full = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey: `onchain-${remote}-${windowed}`
		});
		const { mmrStart, mmrEnd, ...windowless } = full;
		void mmrStart;
		void mmrEnd;
		const eventBody = JSON.stringify(windowed ? full : windowless);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(keys),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				fetchImpl,
				remoteBearerEnv: { USER_SIGNER_BEARER: 'user-bearer-token' },
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(200);
		expect(submitted.mmrStart).toBe(start);
		expect(submitted.mmrEnd).toBe(end);
		expect(typeof submitted.onchainSignature).toBe('string');
		await assertOnchainSignatureVerifies(
			submitted.onchainSignature!,
			{
				logIdHex: TEST_LOG_ID,
				mmrStart: BigInt(submitted.mmrStart!),
				mmrEnd: BigInt(submitted.mmrEnd!),
				delegatedPublicKeyCbor
			},
			root.rootSignerAddressBytes
		);
	});

	// A remote signer's on-chain proof is checked before submit, as the
	// certificate is: the coordinator would 400 a signature it cannot verify.
	it.each([
		{
			name: 'the signer call fails',
			respond: (_sig: Uint8Array) => new Response('boom', { status: 500 })
		},
		{
			name: 'the signature is high-s (malleable twin)',
			respond: (sig: Uint8Array) => {
				const s = BigInt(`0x${Buffer.from(sig.slice(32, 64)).toString('hex')}`);
				const high = new Uint8Array(sig);
				high.set(Buffer.from((secp256k1.CURVE.n - s).toString(16).padStart(64, '0'), 'hex'), 32);
				high[64] = sig[64]! ^ 1;
				return new Response(JSON.stringify({ signature: bytesToBase64(high) }), { status: 200 });
			}
		}
	])('returns 502 and clears the reservation when $name', async ({ respond }) => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const seenStore = new MemorySeenStore();
		const signerUrl = 'http://signer.test/v1/sign';
		const keys = JSON.stringify({
			[TEST_LOG_ID]: {
				alg: 'KS256',
				rootSignerAddress: root.rootSignerAddress,
				kind: 'remote',
				signerUrl,
				keyRef: 'remote-key-ref'
			}
		});
		const privateKeyBytes = Uint8Array.from(Buffer.from(root.privateKeyHex, 'hex'));
		let signCalls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== signerUrl) throw new Error(`unexpected fetch: ${String(input)}`);
			signCalls += 1;
			const body = JSON.parse(String(init?.body)) as { sigStructure: string };
			const hash = keccak_256(base64ToBytes(body.sigStructure));
			const sig = secp256k1.sign(hash, privateKeyBytes, { lowS: true });
			const out = new Uint8Array(65);
			out.set(sig.toCompactRawBytes(), 0);
			out[64] = sig.recovery ?? 0;
			// First call (certificate) succeeds; second (on-chain proof) is bad.
			if (signCalls > 1) return respond(out);
			return new Response(JSON.stringify({ signature: bytesToBase64(out) }), { status: 200 });
		});
		const eventBody = JSON.stringify(
			buildDelegationRequiredEvent({ root, delegatedPublicKeyCbor, requestKey: 'onchain-fail' })
		);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(keys),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ ok: false, error: 'delegation signing failed' });
		expect(await seenStore.has('onchain-fail')).toBe(false);
		expect(signCalls).toBe(2);
	});
});

describe('delegation-in-advance (window-less delivery, FOR-524)', () => {
	/**
	 * ADR-0050 §2: webhook signers receive the same uniform delivery as demand
	 * pendings, and the standing delegate-key event states NO window — the
	 * signer chooses its own bounds. The agent used to 400 these outright, so
	 * it could never perform delegation-in-advance and any log routed to it
	 * stalled on "delegation material pending".
	 */
	it('accepts a window-less event and signs over the signer-chosen horizon', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();

		let submitted: { mmrStart?: string; mmrEnd?: string; certificate?: string } = {};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/api/delegations/certificate')) {
				const body = JSON.parse(String(init?.body)) as {
					mmrStart: string;
					mmrEnd: string;
					certificate: string;
				};
				submitted = body;
				// The certificate must verify against the root, exactly as a
				// windowed submission does — an advance cert is not a lesser one.
				await assertCertificateVerifies(body.certificate, root.rootSignerAddressBytes);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const windowedEvent = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey: 'advance-request-key'
		});
		// Strip the window: this is what the coordinator sends for a standing key.
		const { mmrStart, mmrEnd, ...windowless } = windowedEvent;
		void mmrStart;
		void mmrEnd;
		const eventBody = JSON.stringify(windowless);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(200);
		// The bounds the signer chose, not undefined echoed back, as the
		// coordinator's canonical decimal strings.
		expect(submitted.mmrStart).toBe(String(ADVANCE_MMR_START));
		expect(submitted.mmrEnd).toBe(String(ADVANCE_HORIZON_SPAN));
	});

	it('still rejects a HALF-stated window as malformed', async () => {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();

		// One bound without the other is not a shape the coordinator emits;
		// accepting it would silently invent the missing half.
		const fullWindowEvent = buildDelegationRequiredEvent({
			root,
			delegatedPublicKeyCbor,
			requestKey: 'half-window-key'
		});
		const { mmrEnd, ...halfWindow } = fullWindowEvent;
		void mmrEnd;
		const eventBody = JSON.stringify(halfWindow);

		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody, privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				fetchImpl: vi.fn(async () => {
					throw new Error('must not submit a half-stated window');
				}),
				nowSeconds: NOW
			}
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false });
	});
});

describe('demanded-window widening (FOR-612)', () => {
	/**
	 * Signing exactly the demanded window meant every later seal missed
	 * coverage and paged the owner again: one owner signature per seal
	 * window. ADR-0050 §2 lets the signer cover "at least the demanded
	 * window", so the agent signs from 0 to a span past the demanded end.
	 */
	async function signWindowedEvent(window: { mmrStart: unknown; mmrEnd: unknown }) {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();

		let submitted: { mmrStart?: string; mmrEnd?: string; certificate?: string } = {};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/api/delegations/certificate')) {
				submitted = JSON.parse(String(init?.body)) as typeof submitted;
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		const event = {
			...buildDelegationRequiredEvent({
				root,
				delegatedPublicKeyCbor,
				requestKey: 'windowed-request-key'
			}),
			...window
		};
		const seenStore = new MemorySeenStore();
		const response = await handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore,
				...TEST_AGENT_DEPS,
				fetchImpl,
				nowSeconds: NOW
			}
		);
		return { response, submitted, root, seenStore };
	}

	it('signs [0, mmrEnd + span] for a demanded window', async () => {
		const { response, submitted, root, seenStore } = await signWindowedEvent({
			mmrStart: '7',
			mmrEnd: '21'
		});

		expect(response.status).toBe(200);
		expect(submitted.mmrStart).toBe('0');
		expect(submitted.mmrEnd).toBe(String(21n + ADVANCE_HORIZON_SPAN));
		await assertCertificateVerifies(submitted.certificate!, root.rootSignerAddressBytes);
		// The coordinator requires the submitted range to equal the
		// certificate's own range.
		const info = parseDelegationCertificate(
			Uint8Array.from(atob(submitted.certificate!), (c) => c.charCodeAt(0))
		);
		expect([info.mmrStart, info.mmrEnd]).toEqual([0n, 21n + ADVANCE_HORIZON_SPAN]);
		// Dedup stays keyed on the coordinator's request key.
		expect(await seenStore.has('windowed-request-key')).toBe(true);
	});

	/** Decode the submitted certificate and return its signed range. */
	function certificateRange(certificateB64: string): [bigint, bigint] {
		const info = parseDelegationCertificate(
			Uint8Array.from(atob(certificateB64), (c) => c.charCodeAt(0))
		);
		return [info.mmrStart, info.mmrEnd];
	}

	it('widens past uint32 without a cap (FOR-613)', async () => {
		// FOR-612 capped the widened end at 2^32-1 because delegation-cose
		// 0.1.x (cbor-x) wrote larger integers as float64. 0.5.0 encodes
		// uint64 canonically, so the cap is gone.
		const { response, submitted } = await signWindowedEvent({
			mmrStart: '4294967040',
			mmrEnd: '4294967280'
		});

		expect(response.status).toBe(200);
		expect(submitted.mmrStart).toBe('0');
		expect(submitted.mmrEnd).toBe(String(4294967280n + ADVANCE_HORIZON_SPAN));
	});

	it('signs, submits and validates a window above 2^53 exactly', async () => {
		const demandedEnd = (1n << 53n) + 1n;
		const { response, submitted, root } = await signWindowedEvent({
			mmrStart: String(demandedEnd - 10n),
			mmrEnd: String(demandedEnd)
		});

		expect(response.status).toBe(200);
		const expectedEnd = demandedEnd + ADVANCE_HORIZON_SPAN;
		// A JS number would round this; the decimal string must not.
		expect(submitted.mmrEnd).toBe(expectedEnd.toString());
		await assertCertificateVerifies(submitted.certificate!, root.rootSignerAddressBytes);
		expect(certificateRange(submitted.certificate!)).toEqual([0n, expectedEnd]);
	});

	it.each([
		['just below 2^64-1', UINT64_MAX - 10n],
		['at 2^64-1', UINT64_MAX]
	])('clamps the widened end at 2^64-1 when demanded %s', async (_label, demandedEnd) => {
		const { response, submitted } = await signWindowedEvent({
			mmrStart: '0',
			mmrEnd: String(demandedEnd)
		});

		expect(response.status).toBe(200);
		expect(submitted.mmrEnd).toBe('18446744073709551615');
		expect(certificateRange(submitted.certificate!)).toEqual([0n, UINT64_MAX]);
	});
});

describe('delegation.required range wire format', () => {
	async function postWindow(window: Record<string, unknown>) {
		const root = await generateTestKs256Root();
		const delegatedPublicKeyCbor = await generateDelegatedPublicKeyCbor();
		const { privateKey, publicJwk } = await generateWebhookSigningKeyPair();
		const event = {
			...buildDelegationRequiredEvent({ root, delegatedPublicKeyCbor }),
			...window
		};
		return handleDelegationRequired(
			await signedWebhookRequest({ eventBody: JSON.stringify(event), privateKey }),
			{
				jwksResolver: createJwksResolver(publicJwk),
				keyRegistry: new KeyRegistry(operatorKeysJson(root)),
				seenStore: new MemorySeenStore(),
				...TEST_AGENT_DEPS,
				fetchImpl: vi.fn(async () => {
					throw new Error('must not submit a malformed window');
				}),
				nowSeconds: NOW
			}
		);
	}

	it.each([
		['JSON numbers', { mmrStart: 1, mmrEnd: 8 }],
		['a leading zero', { mmrStart: '01', mmrEnd: '8' }],
		['a value above 2^64-1', { mmrStart: '0', mmrEnd: '18446744073709551616' }],
		['start above end', { mmrStart: '9', mmrEnd: '8' }]
	])('rejects %s with 400', async (_label, window) => {
		const response = await postWindow(window);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false });
	});
});
