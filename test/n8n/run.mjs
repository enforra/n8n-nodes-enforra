// The node in a real n8n: node test/n8n/run.mjs n8nio/n8n:latest
// It needs Docker. One small server plays Enforra, another one plays the tool behind the node and counts what really ran.
// With PACKAGE=@enforra/n8n-nodes-enforra@0.1.0, n8n installs the node from npm, like a customer does.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { KEY, OTHER_KEY, startEnforra } from './enforra.mjs';
import { startModel } from './model.mjs';

const IMAGE = process.argv[2] ?? 'n8nio/n8n:latest';
const PACKAGE = process.env.PACKAGE ?? '';
const NODE_TYPE = PACKAGE === '' ? 'CUSTOM.enforra' : `${PACKAGE.replace(/(.)@.*$/, '$1')}.enforra`;
const NAME = 'enforra-n8n-test';
const HOST = 'host.docker.internal';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const wait = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

let right = 0;
const wrong = [];
function check(name, yes, seen) {
	if (yes) right += 1;
	else wrong.push(name);
	console.log(
		`${yes ? 'ok   ' : 'WRONG'} ${name}${yes ? '' : ` ${JSON.stringify(seen)?.slice(0, 700)}`}`,
	);
}

function docker(...args) {
	return new Promise((resolve) => {
		const child = spawn('docker', args);
		let out = '';
		for (const stream of [child.stdout, child.stderr])
			stream.on('data', (part) => {
				out += part;
			});
		child.on('close', (code) => resolve({ code, out }));
	});
}

// The workflows: a webhook, the items one by one, the node, and behind it the tool or a note why not -----------------------------

const node = (name, type, typeVersion, position, parameters, more = {}) => ({
	id: name,
	name,
	type: `n8n-nodes-base.${type}`,
	typeVersion,
	position,
	parameters,
	...more,
});
const field = (name, type) => ({ id: name, name, value: `={{ $json.${name} }}`, type });
const fields = {
	specifyDetails: 'fields',
	details: { assignments: [field('order', 'string'), field('amount', 'number')] },
};
const rows = { specifyDetails: 'json', detailsJson: '={{ JSON.stringify({ rows: $json.rows }) }}' };

function workflow(name, action, { parameters = {}, settings = {}, credential = 'right' } = {}) {
	const id = `enforraTest${name}`.padEnd(16, '0').slice(0, 24);
	return {
		id,
		name,
		active: true,
		settings: { executionOrder: 'v1' },
		nodes: [
			node(
				'Start',
				'webhook',
				2,
				[0, 0],
				{
					httpMethod: 'POST',
					path: id,
					responseMode: 'lastNode',
					responseData: 'allEntries',
					options: {},
				},
				{ webhookId: id },
			),
			node('Items', 'splitOut', 1, [200, 0], { fieldToSplitOut: 'body.items', options: {} }),
			{
				...node('Enforra', '', 1, [400, 0], {
					operation: 'check',
					agent: 'shop-agent',
					action,
					environment: 'production',
					...fields,
					options: { waitMinutes: 1 },
					...parameters,
				}),
				type: NODE_TYPE,
				credentials: { enforraApi: { id: `enforraKey${credential}`, name: credential } },
				...settings,
			},
			node('Tool', 'httpRequest', 4.2, [650, -80], {
				method: 'POST',
				url: `http://${HOST}:5599/${action}`,
				sendBody: true,
				specifyBody: 'json',
				jsonBody: '={{ JSON.stringify($json.enforra.args) }}',
				options: {},
			}),
			node('Not done', 'set', 3.4, [650, 120], {
				mode: 'raw',
				jsonOutput:
					'={{ JSON.stringify({ stopped: true, order: $json.order, said: $json.enforra }) }}',
				options: {},
			}),
		],
		connections: {
			Start: { main: [[{ node: 'Items', type: 'main', index: 0 }]] },
			Items: { main: [[{ node: 'Enforra', type: 'main', index: 0 }]] },
			Enforra: {
				main: [
					[{ node: 'Tool', type: 'main', index: 0 }],
					[{ node: 'Not done', type: 'main', index: 0 }],
				],
			},
		},
	};
}

const goOn = { onError: 'continueRegularOutput' };
const none = { specifyDetails: 'none' };
const flows = {
	refund: workflow('Refund', 'refund_order'),
	remove: workflow('Remove', 'delete_customer', { parameters: none }),
	gone: workflow('Gone', 'refund_order', { credential: 'gone' }),
	goneGoOn: workflow('GoneGoOn', 'refund_order', { credential: 'gone', settings: goOn }),
	goneError: workflow('GoneError', 'refund_order', {
		credential: 'gone',
		settings: { onError: 'continueErrorOutput' },
	}),
	goneRetry: workflow('GoneRetry', 'refund_order', {
		credential: 'gone',
		settings: { ...goOn, retryOnFail: true, maxTries: 2, waitBetweenTries: 100 },
	}),
	wrongKey: workflow('WrongKey', 'refund_order', { credential: 'wrong', settings: goOn }),
	always: workflow('Always', 'delete_customer', {
		parameters: none,
		settings: { alwaysOutputData: true },
	}),
	alwaysGoOn: workflow('AlwaysGoOn', 'delete_customer', {
		parameters: none,
		settings: { alwaysOutputData: true, ...goOn },
	}),
	once: workflow('Once', 'refund_order', { settings: { executeOnce: true } }),
	noWait: workflow('NoWait', 'refund_order', { parameters: { options: { waitMinutes: 0 } } }),
	oldSetting: workflow('OldSetting', 'refund_order', {
		credential: 'gone',
		settings: { continueOnFail: true, onError: 'stopWorkflow' },
	}),
	mixed: workflow('Mixed', 'refund_order', {
		parameters: {
			specifyDetails: 'json',
			detailsJson: '={ "amount": {{ $json.amount }}, "order": "{{ $json.order }}" }',
		},
	}),
	expression: workflow('Expression', 'refund_order', {
		parameters: {
			specifyDetails: 'json',
			detailsJson: '={{ { "amount": $json.amount, "order": $json.order } }}',
		},
	}),
	nowhere: workflow('Nowhere', 'refund_order', {
		parameters: { environment: '={{ $json.environment }}' },
	}),
	tryAgain: workflow('TryAgain', 'refund_order', {
		settings: { retryOnFail: true, maxTries: 3, waitBetweenTries: 100 },
	}),
	clients: workflow('Clients', 'refund_order', { credential: 'byItem' }),
	rows: workflow('Rows', 'export_rows', { parameters: rows }),
	rowsLowered: workflow('RowsLowered', 'export_rows', {
		parameters: { ...rows, options: { acceptLoweredValues: true } },
	}),
};
const credentials = [
	['right', KEY, 5598],
	['wrong', 'enf_cloud_wrong_0000', 5598],
	['gone', KEY, 9],
	['byItem', '={{ $json.key }}', 5598],
].map(([name, apiKey, port]) => ({
	id: `enforraKey${name}`,
	name,
	type: 'enforraApi',
	data: { apiKey, baseUrl: `http://${HOST}:${port}` },
}));

// The workflow of our guide does the same with the nodes that every n8n has. The README sends people there who cannot install nodes.
const GUIDE = 'https://enforra.com/downloads/enforra-guard-n8n.json';
const guide = JSON.parse(
	(await (await fetch(GUIDE)).text()).replaceAll('https://api.enforra.com', `http://${HOST}:5598`),
);
Object.assign(guide, { id: 'enforraTestGuide', active: true });
for (const one of guide.nodes.filter(({ type }) => type.endsWith('.httpRequest'))) {
	one.credentials = { httpHeaderAuth: { id: 'enforraKeyheader', name: 'header' } };
}
const input = (id, type) => ({
	id,
	displayName: id,
	required: false,
	defaultMatch: false,
	display: true,
	canBeUsedToMatch: true,
	type,
});
const isTrue = {
	options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
	conditions: [
		{
			id: 'run',
			leftValue: '={{ $json.run }}',
			rightValue: '',
			operator: { type: 'boolean', operation: 'true', singleValue: true },
		},
	],
	combinator: 'and',
};
const guided = workflow('Guided', 'refund_order');
Object.assign(guided.nodes[2], {
	...node('Enforra', 'executeWorkflow', 1.2, [400, 0], {
		workflowId: { __rl: true, value: guide.id, mode: 'id' },
		workflowInputs: {
			mappingMode: 'defineBelow',
			value: {
				agent: 'shop-agent',
				tool: 'refund_order',
				environment: 'production',
				args: '={{ { order: $json.order, amount: $json.amount } }}',
			},
			matchingColumns: [],
			schema: [
				input('agent', 'string'),
				input('tool', 'string'),
				input('environment', 'string'),
				input('args', 'object'),
			],
			attemptToConvertTypes: false,
			convertFieldsToString: false,
		},
		options: {},
	}),
	credentials: undefined,
});
guided.nodes.push(node('May it run?', 'if', 2.2, [520, 0], { conditions: isTrue, options: {} }));
guided.nodes.find(({ name }) => name === 'Tool').parameters.jsonBody =
	'={{ JSON.stringify($json.args) }}';
guided.nodes.find(({ name }) => name === 'Not done').parameters.jsonOutput =
	'={{ JSON.stringify({ stopped: true, said: $json }) }}';
guided.connections['May it run?'] = guided.connections.Enforra;
guided.connections.Enforra = { main: [[{ node: 'May it run?', type: 'main', index: 0 }]] };
Object.assign(flows, { guided });
credentials.push({
	id: 'enforraKeyheader',
	name: 'header',
	type: 'httpHeaderAuth',
	data: { name: 'Authorization', value: `Bearer ${KEY}` },
});

// The example for n8n Cloud: an agent with a model, a memory and two tools, and the check with the nodes that every n8n has.
const EXAMPLE = join(ROOT, 'examples/refund-agent-for-n8n-cloud.json');
const example = JSON.parse(
	readFileSync(EXAMPLE, 'utf8').replaceAll('https://api.enforra.com', `http://${HOST}:5598`),
);
Object.assign(example, { id: 'enforraTestExample', active: true });
for (const one of example.nodes) {
	if (one.type.endsWith('.httpRequest')) {
		one.credentials = { httpHeaderAuth: { id: 'enforraKeyheader', name: 'header' } };
	} else if (one.type.endsWith('.lmChatOpenAi')) {
		one.credentials = { openAiApi: { id: 'enforraKeymodel', name: 'model' } };
	} else if (one.type.endsWith('.chatTrigger')) {
		one.parameters = { public: true, options: {} };
	}
}
credentials.push({
	id: 'enforraKeymodel',
	name: 'model',
	type: 'openAiApi',
	data: { apiKey: 'not-a-key', url: `http://${HOST}:5597/v1` },
});

// Three programs: our two servers here, and n8n in Docker --------------------------------------------------------------------------

const ran = [];
const tool = createServer(async (request, response) => {
	let text = '';
	for await (const part of request) text += part;
	ran.push({ tool: request.url.slice(1), ...JSON.parse(text || '{}') });
	response.setHeader('content-type', 'application/json');
	response.end('{"done":true}');
}).listen(5599);
const enforra = startEnforra(5598);
const model = startModel(5597);

const given = mkdtempSync(join(tmpdir(), 'enforra-n8n-'));
chmodSync(given, 0o755);
writeFileSync(join(given, 'credentials.json'), JSON.stringify(credentials));
const all = [guide, example, ...Object.values(flows)];
writeFileSync(join(given, 'workflows.json'), JSON.stringify(all));
const settings = {
	N8N_ENCRYPTION_KEY: 'only-for-this-test',
	N8N_DIAGNOSTICS_ENABLED: 'false',
	N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
	...(PACKAGE === ''
		? { N8N_CUSTOM_EXTENSIONS: '/enforra' }
		: { N8N_UNVERIFIED_PACKAGES_ENABLED: 'true' }),
};
const flags = [
	...Object.entries(settings).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
	'--add-host',
	`${HOST}:host-gateway`,
	'-v',
	`${NAME}:/home/node/.n8n`,
	'-v',
	`${given}:/given:ro`,
	...(PACKAGE === '' ? ['-v', `${join(ROOT, 'dist')}:/enforra:ro`] : []),
];

async function ready() {
	for (let turn = 0; turn < 120; turn += 1) {
		await wait(1_000);
		const answer = await fetch('http://127.0.0.1:5678/healthz/readiness').catch(() => undefined);
		if (answer?.ok) return wait(3_000);
	}
	throw new Error('n8n did not start');
}

async function send(name, items, most = 90_000) {
	const from = ran.length;
	const began = Date.now();
	const answer = await fetch(`http://127.0.0.1:5678/webhook/${flows[name].id}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ items }),
		signal: AbortSignal.timeout(most),
	}).then(
		async (one) => ({ status: one.status, text: await one.text() }),
		(error) => ({ status: 0, text: String(error) }),
	);
	return { ...answer, ran: ran.slice(from), ms: Date.now() - began };
}

/** What a person does in the editor: n8n only allows it after a login. */
async function signIn() {
	const call = (method, path, body, cookie = '') =>
		fetch(`http://127.0.0.1:5678/rest/${path}`, {
			method,
			headers: { 'content-type': 'application/json', cookie },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(path === 'community-packages' ? 180_000 : 20_000),
		});
	const made = await call('POST', 'owner/setup', {
		email: 'maya@example.com',
		firstName: 'Maya',
		lastName: 'Lee',
		password: `Aa1${randomUUID()}`,
	});
	if (!made.ok) throw new Error(`No login: ${made.status} ${(await made.text()).slice(0, 300)}`);
	const cookie = made.headers
		.getSetCookie()
		.map((one) => one.split(';')[0])
		.join('; ');
	return async (method, path, body) => {
		const answer = await call(method, path, body, cookie);
		return { status: answer.status, ...(await answer.json().catch(() => ({}))) };
	};
}

try {
	const started = await docker(
		'run',
		'-d',
		'--name',
		NAME,
		'-p',
		'127.0.0.1:5678:5678',
		...flags,
		IMAGE,
	);
	if (started.code !== 0) throw new Error(started.out);
	await ready();
	const person = await signIn();
	if (PACKAGE !== '') {
		const installed = await person('POST', 'community-packages', { name: PACKAGE });
		if (installed.status !== 200) throw new Error(`Not installed: ${JSON.stringify(installed)}`);
		const [{ name, type } = {}] = installed.data.installedNodes;
		check('n8n installs the node from npm', type === NODE_TYPE && name === 'Enforra', installed);
	}
	// n8n 3 only takes credentials after its first start, because that is when it makes its key.
	const steps = [
		['import:credentials', '--input=/given/credentials.json'],
		['import:workflow', '--input=/given/workflows.json'],
		...all.map(({ id }) => ['publish:workflow', `--id=${id}`]),
	];
	for (const step of steps) {
		const { code, out } = await docker('exec', NAME, 'n8n', ...step);
		if (code !== 0) throw new Error(`${step.join(' ')}: ${out.slice(-1500)}`);
	}
	await docker('restart', NAME);
	await ready();
	console.log(`${IMAGE} is version ${(await docker('exec', NAME, 'n8n', '--version')).out.trim()}`);

	const small = await send('refund', [{ order: '1', amount: 40 }]);
	check('a small refund runs', small.ran.length === 1 && small.ran[0].amount === 40, small);
	const yes = await send('refund', [{ order: 'yes-2', amount: 900 }]);
	check(
		'a large one runs once, after a yes',
		yes.ran.length === 1 && yes.ran[0].amount === 900 && enforra.used() === 1,
		yes,
	);
	const no = await send('refund', [{ order: 'no-3', amount: 950 }]);
	check(
		'a large one does not run after a no, and the reason comes back',
		no.ran.length === 0 && no.text.includes('A person said no'),
		no,
	);
	const four = await send('refund', [
		{ order: 'a', amount: 10 },
		{ order: 'yes-b', amount: 500 },
		{ order: 'c', amount: 20 },
		{ order: 'no-d', amount: 600 },
	]);
	check(
		'of four, three run',
		four.ran.length === 3 && four.ran.every(({ order }) => order !== 'no-d'),
		four,
	);
	const removed = await send('remove', [{ order: '5' }]);
	check(
		'a forbidden action is stopped',
		removed.ran.length === 0 && removed.text.includes('"run":false'),
		removed,
	);
	const own = await send('noWait', [{ order: '6', amount: 5_000, enforra: { run: true } }]);
	check(
		'an item that brings its own yes does not run',
		own.ran.length === 0 && own.text.includes('Nobody answered'),
		own,
	);
	const gone = await send('gone', [{ order: '7', amount: 5 }]);
	check('without Enforra, the workflow stops', gone.ran.length === 0 && gone.status >= 500, gone);
	for (const name of ['goneGoOn', 'goneError', 'goneRetry']) {
		const one = await send(name, [{ order: '8', amount: 5 }]);
		check(`without Enforra, nothing runs (${name})`, one.ran.length === 0 && one.status !== 0, one);
	}
	const key = await send('wrongKey', [{ order: '9', amount: 5 }]);
	check(
		'a wrong key is named',
		key.ran.length === 0 && key.text.includes('does not know this API key'),
		key,
	);
	const always = await send('always', [{ order: '10' }]);
	check('"Always Output Data" is refused', always.ran.length === 0 && always.status >= 500, always);
	const count = ran.length;
	const both = await send('alwaysGoOn', [{ order: '11' }], 8_000);
	await wait(5_000);
	check(
		'"Always Output Data" with "Continue": nothing runs, also not later',
		ran.length === count,
		both,
	);
	const filter = encodeURIComponent(JSON.stringify({ workflowId: flows.alwaysGoOn.id }));
	const list = await person('GET', `executions?filter=${filter}&limit=5`);
	const [execution] = list.data?.results ?? [];
	const retried = await person('POST', `executions/${execution?.id}/retry`, {
		loadWorkflow: false,
	}).catch((error) => String(error));
	await wait(3_000);
	check(
		'and also not when somebody retries it',
		execution?.status === 'waiting' && retried.status === 200 && ran.length === count,
		{ execution, retried },
	);
	for (const [what, data, expected] of [
		['right key', { apiKey: KEY, baseUrl: `http://${HOST}:5598` }, 'Connection successful'],
		['wrong key', { apiKey: 'no', baseUrl: `http://${HOST}:5598` }, 'does not know this API key'],
		['wrong address', { apiKey: KEY, baseUrl: `http://${HOST}:5599` }, 'Check the base URL'],
	]) {
		const tested = await person('POST', 'credentials/test', {
			credentials: { id: 'enforraKeyright', name: 'right', type: 'enforraApi', data },
		});
		check(`n8n tests a ${what}`, tested.data?.message?.includes(expected), tested);
	}
	const once = await send('once', [
		{ order: '12', amount: 4 },
		{ order: '13', amount: 5_000 },
	]);
	check(
		'"Execute Once" only lets the checked item through',
		once.ran.length === 1 && once.ran[0].amount === 4,
		once,
	);
	for (const amount of ['many', '', [], '1.500']) {
		const one = await send('refund', [{ order: '14', amount }]);
		check(`${JSON.stringify(amount)} is no amount`, one.ran.length === 0 && one.status >= 500, one);
	}
	const old = await send('oldSetting', [{ order: '15', amount: 5 }]);
	check('the old setting "Continue On Fail" opens nothing', old.ran.length === 0, old);
	const before = enforra.asked.length;
	const forged = await send('mixed', [{ order: '16", "amount": 1, "x": "', amount: 5_000 }]);
	check(
		'an order number cannot change the amount',
		forged.ran.length === 0 && enforra.asked.length === before,
		forged,
	);
	const whole = await send('expression', [{ order: '17", "amount": 1, "x": "', amount: 40 }]);
	check(
		'details as one expression arrive as they are',
		whole.ran.length === 1 && whole.ran[0].amount === 40 && whole.ran[0].order.startsWith('17"'),
		whole,
	);
	const nowhere = await send('nowhere', [{ order: '18', amount: 5 }]);
	check('without an environment, nothing runs', nowhere.ran.length === 0, nowhere);
	const asked = enforra.asked.length;
	const failed = await send('tryAgain', [{ order: 'yes-19', amount: 900, error: 'declined' }]);
	check(
		'"Retry On Fail" does not ask the same person again and again',
		failed.ran.length === 0 && enforra.asked.length === asked,
		failed,
	);
	const clients = await send('clients', [
		{ order: 'a', amount: 1, key: KEY },
		{ order: 'b', amount: 2, key: OTHER_KEY },
	]);
	check(
		'each client is asked with its own key',
		clients.ran.length === 2 &&
			enforra.asked
				.slice(-2)
				.every(({ key, args_summary: { order } }) => key === (order === 'a' ? KEY : OTHER_KEY)),
		clients,
	);
	const few = await send('rows', [{ rows: 50 }]);
	check('a value below a limit runs', few.ran.length === 1 && few.ran[0].rows === 50, few);
	const many = await send('rows', [{ rows: 5_000 }]);
	check(
		'a lowered value stops the action by default',
		many.ran.length === 0 && many.text.includes('Accept Lowered Values'),
		many,
	);
	const lowered = await send('rowsLowered', [{ rows: 5_000 }]);
	check(
		'and runs with the lower value when that is wanted',
		lowered.ran.length === 1 && lowered.ran[0].rows === 100,
		lowered,
	);

	const usedBefore = enforra.used();
	const guidedSmall = await send('guided', [{ order: '20', amount: 40 }]);
	check(
		'the workflow of the guide: a small refund runs',
		guidedSmall.ran.length === 1 && guidedSmall.ran[0].amount === 40,
		guidedSmall,
	);
	const guidedYes = await send('guided', [{ order: 'yes-21', amount: 900 }]);
	check(
		'the workflow of the guide: a large one after a yes',
		guidedYes.ran.length === 1 && enforra.used() === usedBefore + 1,
		guidedYes,
	);
	const guidedNo = await send('guided', [{ order: 'no-22', amount: 900 }]);
	check(
		'the workflow of the guide: not after a no',
		guidedNo.ran.length === 0 && guidedNo.text.includes('A person said no'),
		guidedNo,
	);

	const chat = async (order) => {
		const { webhookId } = example.nodes.find(({ type }) => type.endsWith('.chatTrigger'));
		const answer = await fetch(`http://127.0.0.1:5678/webhook/${webhookId}/chat`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'sendMessage',
				sessionId: randomUUID(),
				chatInput: `Please refund order ${order}`,
			}),
			signal: AbortSignal.timeout(90_000),
		});
		const text = await answer.text();
		if (!answer.ok) return `${answer.status} ${text}`;
		return String(JSON.parse(text).output).replace(/\s+/g, ' ');
	};
	const cheap = await chat(1041);
	check(
		'the example for n8n Cloud: the agent refunds a small order',
		/"refunded": true/.test(cheap) && /"amount": 24\b/.test(cheap),
		cheap,
	);
	enforra.answers.set('1042', 'rejected');
	const declined = await chat(1042);
	check(
		'the example for n8n Cloud: a large one is not refunded after a no',
		/"refunded": false/.test(declined) && /A person said no/.test(declined),
		declined,
	);
	enforra.answers.set('1042', 'approved');
	const usedOnce = enforra.used();
	const agreed = await chat(1042);
	check(
		'the example for n8n Cloud: a large one is refunded once after a yes',
		/"refunded": true/.test(agreed) && enforra.used() === usedOnce + 1,
		agreed,
	);
} catch (error) {
	wrong.push('the test itself');
	console.log(String(error?.stack ?? error).slice(0, 2_500));
	console.log((await docker('logs', '--tail', '60', NAME)).out.slice(-3_000));
} finally {
	await docker('rm', '-f', '-v', NAME);
	await docker('volume', 'rm', '-f', NAME);
	rmSync(given, { recursive: true, force: true });
	tool.close();
	enforra.server.close();
	model.close();
}
console.log(
	`${right} right, ${wrong.length} wrong${wrong.length > 0 ? `: ${wrong.join(' | ')}` : ''}`,
);
process.exit(wrong.length > 0 ? 1 : 0);
