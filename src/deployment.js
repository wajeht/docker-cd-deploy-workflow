import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { AUTH_PATH, previewId, isTinyauthPreview } from './preview.js';

const REGEX_COMMIT_SHA = /^[a-f0-9]{40}$/;
const REGEX_PR_NUMBER = /^[1-9][0-9]*$/;
const REGEX_PREVIEW_NAME = /^(.+)-pr-([0-9]+)$/;

const DEPLOYMENT_ACTIONS = Object.freeze({
	request: requestDeployment,
	deploy: markDeploymentSuccess,
	cleanup: cleanupDeployments,
	'cleanup-labels': cleanupPreviewLabels,
});

function createGitHubApi(token, repo) {
	const apiBase = `https://api.github.com/repos/${repo}`;
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: 'application/vnd.github+json',
		'Content-Type': 'application/json',
		'X-GitHub-Api-Version': '2022-11-28',
	};

	return async function requestGitHub(path, options = {}) {
		const res = await fetch(`${apiBase}${path}`, { headers, ...options });
		if (!res.ok) {
			throw new Error(
				`GitHub API ${options.method ?? 'GET'} ${path}: ${res.status}`,
			);
		}
		return res;
	};
}

async function requestDeployment(githubApi, args) {
	const environment = args['environment'];
	const ref = args['ref'] ?? 'main';
	const production = args['production'] === 'true';
	const res = await githubApi('/deployments', {
		method: 'POST',
		body: JSON.stringify({
			ref,
			environment,
			auto_merge: false,
			required_contexts: [],
			transient_environment: !production,
			production_environment: production,
		}),
	});
	const deployment = await res.json();

	await githubApi(`/deployments/${deployment.id}/statuses`, {
		method: 'POST',
		body: JSON.stringify({
			state: 'in_progress',
			description: 'Deploying temp environment',
		}),
	});

	console.log(`Requested deployment ${deployment.id} for ${environment}`);

	const outputFile = process.env.GITHUB_OUTPUT;
	if (outputFile) {
		fs.appendFileSync(outputFile, `deployment-id=${deployment.id}\n`);
	}
}

function runGit(args) {
	return execFileSync('git', args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

export function isDeploymentCurrent(expected, actual, tempPath, auth = false) {
	if (!REGEX_COMMIT_SHA.test(actual ?? '')) {
		return false;
	}
	try {
		try {
			runGit(['cat-file', '-e', actual]);
		} catch {
			runGit(['fetch', 'origin', 'main']);
		}
		runGit(['merge-base', '--is-ancestor', expected, actual]);
		if (!auth) {
			return (
				runGit(['diff', '--name-only', expected, actual, '--', tempPath]) === ''
			);
		}
		const [, app, pr] = path.basename(tempPath).match(REGEX_PREVIEW_NAME);
		const ownKey = `TINYAUTH_APPS_${previewId(app, pr)}_`;
		function readTinyauthSettings(ref) {
			return runGit(['show', `${ref}:${AUTH_PATH}`])
				.split('\n')
				.filter(function (line) {
					const setting = line.trimStart();
					return (
						!setting.startsWith('TINYAUTH_APPS_PREVIEW') ||
						setting.startsWith(ownKey)
					);
				})
				.join('\n');
		}
		// Other previews may change; our rule and the rest of Tinyauth must still match.
		return readTinyauthSettings(expected) === readTinyauthSettings(actual);
	} catch {
		return false;
	}
}

export async function waitForPreview(
	tempPath,
	{
		protectedPreview = false,
		attempts = 60,
		matches = isDeploymentCurrent,
	} = {},
) {
	const apiUrl = process.env.DOCKER_CD_URL;
	const token = process.env.DOCKER_CD_API_SECRET;
	if (!apiUrl || !token) {
		throw new Error(
			'Preview deploys require DOCKER_CD_URL and DOCKER_CD_API_SECRET',
		);
	}
	const api = new URL(apiUrl);
	if (api.protocol !== 'https:' || api.username || api.password) {
		throw new Error('DOCKER_CD_URL must use HTTPS without URL credentials');
	}
	const expected = runGit(['rev-parse', 'HEAD']);
	const previewProject = path.basename(tempPath);

	async function isProjectReady(project, auth = false) {
		try {
			const response = await fetch(
				new URL(`/api/projects/${encodeURIComponent(project)}`, api),
				{
					headers: { Authorization: `Bearer ${token}` },
					redirect: 'error',
					signal: AbortSignal.timeout(5000),
				},
			);
			if (response.status === 401 || response.status === 403) {
				throw new Error('docker-cd API authentication failed', {
					cause: { status: response.status },
				});
			}
			if (!response.ok) {
				return false;
			}
			const { success, data } = await response.json();
			const health = data?.health;
			if (
				!success ||
				data?.sync !== 'synced' ||
				data.lastDeploy?.status !== 'synced'
			) {
				return false;
			}
			if (
				!(health?.total > 0) ||
				health.running !== health.total ||
				health.starting !== 0 ||
				health.unhealthy !== 0
			) {
				return false;
			}
			if (auth && health.healthy !== health.total) {
				return false;
			}
			return matches(expected, data.lastDeploy.commitSHA, tempPath, auth);
		} catch (error) {
			if (
				error instanceof Error &&
				(error.cause?.status === 401 || error.cause?.status === 403)
			) {
				throw error;
			}
			return false;
		}
	}

	const deadline = Date.now() + 600000;
	for (
		let attempt = 0;
		attempt < attempts && Date.now() < deadline;
		attempt++
	) {
		if (
			(await isProjectReady(previewProject)) &&
			(!protectedPreview || (await isProjectReady('tinyauth', true)))
		) {
			return;
		}
		if (attempt + 1 < attempts) {
			await new Promise((resolve) => setTimeout(resolve, 10000));
		}
	}
	throw new Error(
		'Timed out waiting for Docker-CD to confirm preview readiness',
	);
}

async function markDeploymentSuccess(githubApi, args) {
	const environment = args['environment'];
	const url = args['url'];
	const deploymentId = args['deployment-id'];
	const tempPath = args['app-path'];
	if (!url || !deploymentId || !tempPath) {
		throw new Error(
			'--url, --deployment-id, and --app-path are required for deploy action',
		);
	}

	try {
		const protectedPreview = isTinyauthPreview(tempPath);
		console.log('Waiting for Docker-CD to confirm preview readiness');
		await waitForPreview(tempPath, { protectedPreview });
	} catch (error) {
		await githubApi(`/deployments/${deploymentId}/statuses`, {
			method: 'POST',
			body: JSON.stringify({
				state: 'failure',
				description: 'Could not verify preview readiness',
			}),
		});
		throw error;
	}

	await githubApi(`/deployments/${deploymentId}/statuses`, {
		method: 'POST',
		body: JSON.stringify({
			state: 'success',
			environment_url: url,
			description: 'Temp deploy is ready',
		}),
	});

	console.log(`Deployment ${deploymentId} for ${environment} -> ${url}`);
}

async function cleanupDeployments(githubApi, args) {
	const environment = args['environment'];
	const res = await githubApi(
		`/deployments?environment=${encodeURIComponent(environment)}&per_page=100`,
	);
	const deployments = await res.json();

	for (const deployment of deployments) {
		await githubApi(`/deployments/${deployment.id}/statuses`, {
			method: 'POST',
			body: JSON.stringify({
				state: 'inactive',
				description: 'Temp deploy removed',
			}),
		});

		await githubApi(`/deployments/${deployment.id}`, {
			method: 'DELETE',
		});
	}

	console.log(
		`Cleaned up ${deployments.length} deployment(s) for ${environment}`,
	);
}

async function cleanupPreviewLabels(githubApi, args) {
	const prNumber = args['pr-number'];
	if (!REGEX_PR_NUMBER.test(prNumber)) {
		throw new Error('pr-number must be a positive integer');
	}

	const labelsPath = `/issues/${prNumber}/labels`;
	const previewLabels = new Set();
	for (let page = 1; ; page++) {
		const res = await githubApi(`${labelsPath}?per_page=100&page=${page}`);
		for (const { name } of await res.json()) {
			if (name === 'temp-deploy' || name === 'temp-deploy-with-auth') {
				previewLabels.add(name);
			}
		}
		if (!res.headers.get('link')?.includes('rel="next"')) {
			break;
		}
	}

	// Deleting labels during pagination can shift later results.
	for (const name of previewLabels) {
		await githubApi(`${labelsPath}/${name}`, { method: 'DELETE' });
	}
}

export async function main(argv = process.argv.slice(2)) {
	const { values: args } = parseArgs({
		args: argv,
		options: {
			token: { type: 'string' },
			repo: { type: 'string' },
			action: { type: 'string' },
			environment: { type: 'string' },
			ref: { type: 'string' },
			production: { type: 'string' },
			url: { type: 'string' },
			'deployment-id': { type: 'string' },
			'app-path': { type: 'string' },
			'pr-number': { type: 'string' },
		},
	});
	const action = args['action'];
	const targetArg = action === 'cleanup-labels' ? 'pr-number' : 'environment';
	for (const key of ['token', 'repo', 'action', targetArg]) {
		if (!args[key]) {
			throw new Error(`Missing required arg: --${key}`);
		}
	}
	const githubApi = createGitHubApi(args['token'], args['repo']);

	if (!Object.hasOwn(DEPLOYMENT_ACTIONS, action)) {
		throw new Error(`Unknown action: ${action}`);
	}
	await DEPLOYMENT_ACTIONS[action](githubApi, args);
}

if (
	process.argv[1] &&
	fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
	main().catch(function (err) {
		console.error(err.message);
		process.exit(1);
	});
}
