import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { main, waitForPreview } from './deployment.js';

const REGEX_GITHUB_FAILURE =
	/GitHub API GET \/deployments\?environment=temp%2Fpr-1&per_page=100: 500$/;
const REGEX_TIMEOUT = /Timed out/;
const REGEX_AUTHENTICATION = /authentication/;

function createFetchStub(responses) {
	const calls = [];
	async function requestResponse(url, options = {}) {
		const response = responses.shift() ?? {};
		calls.push({
			url,
			method: options.method ?? 'GET',
			body: options.body ? JSON.parse(options.body) : null,
		});
		return {
			ok: response.ok ?? true,
			status: response.status ?? 200,
			headers: new Headers(response.headers),
			async json() {
				return response.json ?? {};
			},
			async text() {
				return response.text ?? '';
			},
		};
	}
	requestResponse.calls = calls;
	return requestResponse;
}

function mockFetch(t, fetchStub) {
	const previous = globalThis.fetch;
	globalThis.fetch = fetchStub;
	t.after(function () {
		globalThis.fetch = previous;
	});
}

function mockDockerCdEnvironment(t) {
	const values = {
		DOCKER_CD_URL: 'https://cd.example.com',
		DOCKER_CD_API_SECRET: 'test',
	};
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(function () {
			if (previous === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous;
			}
		});
	}
}

function mockGitHubOutput(t) {
	const previous = process.env.GITHUB_OUTPUT;
	const dir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'docker-cd-deploy-workflow-'),
	);
	const outputFile = path.join(dir, 'output');
	process.env.GITHUB_OUTPUT = outputFile;
	t.after(function () {
		if (previous === undefined) {
			delete process.env.GITHUB_OUTPUT;
		} else {
			process.env.GITHUB_OUTPUT = previous;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return outputFile;
}

describe('deployment', function () {
	it('requests a deployment and writes the deployment id output', async function (t) {
		const fetchStub = createFetchStub([{ json: { id: 123 } }, {}]);
		const outputFile = mockGitHubOutput(t);
		mockFetch(t, fetchStub);

		await main([
			'--token',
			'token',
			'--repo',
			'wajeht/app',
			'--action',
			'request',
			'--environment',
			'temp/pr-1',
			'--ref',
			'feature',
		]);

		assert.deepStrictEqual(fetchStub.calls, [
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments',
				method: 'POST',
				body: {
					ref: 'feature',
					environment: 'temp/pr-1',
					auto_merge: false,
					required_contexts: [],
					transient_environment: true,
					production_environment: false,
				},
			},
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments/123/statuses',
				method: 'POST',
				body: {
					state: 'in_progress',
					description: 'Deploying temp environment',
				},
			},
		]);
		assert.strictEqual(
			fs.readFileSync(outputFile, 'utf8'),
			'deployment-id=123\n',
		);
	});

	it('cleans up all deployments for an environment', async function (t) {
		const fetchStub = createFetchStub([
			{ json: [{ id: 1 }, { id: 2 }] },
			{},
			{},
			{},
			{},
		]);
		mockFetch(t, fetchStub);

		await main([
			'--token',
			'token',
			'--repo',
			'wajeht/app',
			'--action',
			'cleanup',
			'--environment',
			'temp/pr-1',
		]);

		assert.deepStrictEqual(fetchStub.calls, [
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments?environment=temp%2Fpr-1&per_page=100',
				method: 'GET',
				body: null,
			},
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments/1/statuses',
				method: 'POST',
				body: {
					state: 'inactive',
					description: 'Temp deploy removed',
				},
			},
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments/1',
				method: 'DELETE',
				body: null,
			},
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments/2/statuses',
				method: 'POST',
				body: {
					state: 'inactive',
					description: 'Temp deploy removed',
				},
			},
			{
				url: 'https://api.github.com/repos/wajeht/app/deployments/2',
				method: 'DELETE',
				body: null,
			},
		]);
	});

	it('removes only preview labels across pages and can be retried', async function (t) {
		const endpoint = 'https://api.github.com/repos/wajeht/app/issues/465/labels';
		const fetchStub = createFetchStub([
			{
				headers: { link: `<${endpoint}?per_page=100&page=2>; rel="next"` },
				json: [{ name: 'temp-deploy' }, { name: 'bug' }],
			},
			{ json: [{ name: 'temp-deploy-with-auth' }, { name: 'temp-deploy-other' }] },
			{},
			{},
			{ json: [{ name: 'bug' }, { name: 'temp-deploy-other' }] },
		]);
		mockFetch(t, fetchStub);
		const args = [
			'--token',
			'token',
			'--repo',
			'wajeht/app',
			'--action',
			'cleanup-labels',
			'--pr-number',
			'465',
		];

		await main(args);
		await main(args);

		assert.deepStrictEqual(fetchStub.calls, [
			{ url: `${endpoint}?per_page=100&page=1`, method: 'GET', body: null },
			{ url: `${endpoint}?per_page=100&page=2`, method: 'GET', body: null },
			{ url: `${endpoint}/temp-deploy`, method: 'DELETE', body: null },
			{ url: `${endpoint}/temp-deploy-with-auth`, method: 'DELETE', body: null },
			{ url: `${endpoint}?per_page=100&page=1`, method: 'GET', body: null },
		]);
	});

	it('rejects invalid PR numbers before requesting labels', async function (t) {
		mockFetch(t, async function unexpectedRequest() {
			assert.fail('Invalid PR numbers must not make HTTP requests');
		});

		await assert.rejects(
			function () {
				return main([
					'--token',
					'token',
					'--repo',
					'wajeht/app',
					'--action',
					'cleanup-labels',
					'--pr-number',
					'465/labels',
				]);
			},
			{ message: 'pr-number must be a positive integer' },
		);
	});

	it('reports GitHub status without exposing upstream response bodies', async function (t) {
		const fetchStub = createFetchStub([
			{ ok: false, status: 500, text: 'secret response details' },
		]);
		mockFetch(t, fetchStub);

		await assert.rejects(function () {
			return main([
				'--token',
				'token',
				'--repo',
				'wajeht/app',
				'--action',
				'cleanup',
				'--environment',
				'temp/pr-1',
			]);
		}, REGEX_GITHUB_FAILURE);
	});

	it('rejects unknown deployment actions without making a request', async function (t) {
		mockFetch(t, async function unexpectedRequest() {
			assert.fail('Unknown actions must not make HTTP requests');
		});
		for (const action of ['invalid', 'constructor', 'toString']) {
			await assert.rejects(
				function () {
					return main([
						'--token',
						'test',
						'--repo',
						'wajeht/app',
						'--environment',
						'pr-42',
						'--action',
						action,
					]);
				},
				{ message: `Unknown action: ${action}` },
			);
		}
	});

	it('checks deployed state instead of accepting a login page', async function (t) {
		mockDockerCdEnvironment(t);
		const ready = {
			sync: 'synced',
			lastDeploy: { status: 'synced', commitSHA: 'a'.repeat(40) },
			health: { total: 1, running: 1, healthy: 1, starting: 0, unhealthy: 0 },
		};
		const options = {
			protectedPreview: true,
			attempts: 1,
			matches: () => true,
		};
		mockFetch(t, async function (url, request) {
			assert.strictEqual(request.redirect, 'error');
			assert.strictEqual(request.headers.Authorization, 'Bearer test');
			return Response.json({ success: true, data: ready });
		});
		await waitForPreview('apps/demo-pr-42', options);
		await assert.rejects(function () {
			return waitForPreview('apps/demo-pr-42', {
				...options,
				matches: () => false,
			});
		}, REGEX_TIMEOUT);
		for (const data of [
			{ ...ready, lastDeploy: { status: 'failed' } },
			{ ...ready, health: { ...ready.health, starting: 1 } },
		]) {
			globalThis.fetch = async function () {
				return Response.json({ success: true, data });
			};
			await assert.rejects(
				() => waitForPreview('apps/demo-pr-42', options),
				REGEX_TIMEOUT,
			);
		}
		globalThis.fetch = async function () {
			return new Response('<html>login</html>');
		};
		await assert.rejects(
			() => waitForPreview('apps/demo-pr-42', options),
			REGEX_TIMEOUT,
		);
		globalThis.fetch = async function () {
			return new Response('', { status: 401 });
		};
		await assert.rejects(
			() => waitForPreview('apps/demo-pr-42', options),
			REGEX_AUTHENTICATION,
		);
	});

	it('reports readiness only after Docker-CD checks the preview and its auth rule', async function (t) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-readiness-'));
		const cwd = process.cwd();
		mockDockerCdEnvironment(t);
		t.after(function () {
			process.chdir(cwd);
			fs.rmSync(dir, { recursive: true, force: true });
		});
		process.chdir(dir);

		function runGit(args) {
			return execFileSync('git', args, {
				encoding: 'utf8',
				stdio: 'pipe',
			}).trim();
		}
		function commitPreview(compose) {
			fs.writeFileSync('apps/demo-pr-42/docker-compose.yml', compose);
			runGit(['add', 'apps']);
			runGit([
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'commit',
				'-m',
				'preview',
			]);
			return {
				success: true,
				data: {
					sync: 'synced',
					lastDeploy: {
						status: 'synced',
						commitSHA: runGit(['rev-parse', 'HEAD']),
					},
					health: {
						total: 1,
						running: 1,
						healthy: 1,
						starting: 0,
						unhealthy: 0,
					},
				},
			};
		}

		runGit(['init']);
		fs.mkdirSync('apps/demo-pr-42', { recursive: true });
		const protectedProject = commitPreview(`services:
  web:
    labels:
      traefik.http.routers.web.middlewares: >-
        tinyauth@file
`);
		const protectedFetch = createFetchStub([
			{ json: protectedProject },
			{ ok: false, status: 401 },
			{},
		]);
		mockFetch(t, protectedFetch);
		const args = [
			'--token',
			'test',
			'--repo',
			'wajeht/app',
			'--action',
			'deploy',
			'--environment',
			'pr-42',
			'--deployment-id',
			'123',
			'--url',
			'https://pr-42.example.com',
			'--app-path',
			'apps/demo-pr-42',
		];

		await assert.rejects(() => main(args), REGEX_AUTHENTICATION);
		assert.strictEqual(
			new URL(protectedFetch.calls[1].url).pathname,
			'/api/projects/tinyauth',
		);
		assert.strictEqual(protectedFetch.calls[2].body.state, 'failure');

		const publicProject = commitPreview(`services:
  web:
    # middlewares=tinyauth@file
    image: nginx
`);
		const publicFetch = createFetchStub([{ json: publicProject }, {}]);
		globalThis.fetch = publicFetch;
		await main(args);
		assert.strictEqual(publicFetch.calls.length, 2);
		assert.strictEqual(
			new URL(publicFetch.calls[0].url).pathname,
			'/api/projects/demo-pr-42',
		);
		assert.strictEqual(publicFetch.calls[1].body.state, 'success');
	});
});
