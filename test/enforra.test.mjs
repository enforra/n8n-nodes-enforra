// The node with a made-up Enforra and a made-up n8n around it. What it promises: nothing runs without a clear yes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it, mock } from 'node:test';

const require = createRequire(import.meta.url);
const { Enforra } = require('../dist/nodes/Enforra/Enforra.node.js');
const { ask, look, use } = require('../dist/nodes/Enforra/check.js');
const {
	detailsFromFields,
	detailsFromJson,
	refuseMixedJson,
} = require('../dist/nodes/Enforra/details.js');
const { EnforraApi } = require('../dist/credentials/EnforraApi.credentials.js');

const DIGEST = 'a'.repeat(64);
const EVENT = '11111111-2222-4333-8444-555555555555';
const yes = {
	decision: 'allow',
	should_execute: true,
	reason: 'matched rule',
	runtime_event_id: EVENT,
};
const person = {
	decision: 'require_approval',
	should_execute: false,
	reason: 'ask first',
	runtime_event_id: EVENT,
	approval_binding_digest: DIGEST,
	effective_args: { amount: 900 },
};
const question = {
	agent: 'shop',
	tool: 'refund_order',
	environment: 'production',
	args: { amount: 900 },
	takesLowered: false,
};
const says =
	(body, status = 201) =>
	async () => ({ status, body });
/** What the node gets when nothing comes back. */
const silence = async () => ({ status: 0, body: { detail: 'connect ECONNREFUSED' } });
const field = (name, value, type) => ({ name, value, type });
const approved = { approval_status: 'approved', approved: true, approval_binding_digest: DIGEST };

const { open } = await ask(says(person), question);

/** The node waits for seconds and minutes. Here the clock runs fast, so nobody has to wait. */
async function fast(work) {
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	try {
		let over = false;
		const result = work().finally(() => {
			over = true;
		});
		result.catch(() => undefined);
		while (!over) {
			await new Promise((resolve) => {
				setImmediate(resolve);
			});
			mock.timers.tick(500);
		}
		return await result;
	} finally {
		mock.timers.reset();
	}
}

/** Plays Enforra for a whole run. Everybody is asked, and `status` and `claim` say how that ends. */
function asks({
	status = async () => ({ body: approved }),
	claim = async () => ({ body: { claimed: true } }),
} = {}) {
	return async (request) => {
		if (request.url.endsWith('/decide')) return { body: person };
		return request.method === 'GET' ? await status(request) : await claim(request);
	};
}

/** Runs the node like n8n does. `answers` plays Enforra: one function for each call. */
async function run({
	items = [{ json: { amount: 40 } }],
	answer,
	parameters = {},
	options = {},
	settings = {},
}) {
	const sent = [];
	const hints = [];
	const metadata = {};
	let waits = false;
	const given = {
		agent: 'shop',
		action: 'refund_order',
		environment: 'production',
		specifyDetails: 'json',
		...parameters,
	};
	const node = {
		id: '1',
		name: 'Enforra',
		type: 'enforra',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
		...settings,
	};
	const context = {
		getInputData: () => items,
		getNode: () => node,
		continueOnFail: () => ['continueRegularOutput', 'continueErrorOutput'].includes(node.onError),
		getNodeParameter: (name, index, otherwise, { rawExpressions = false } = {}) => {
			if (name === 'options') return options;
			if (name === 'detailsJson' && rawExpressions) return given.written ?? '={{ $json }}';
			if (name === 'detailsJson') return given.detailsJson ?? { amount: items[index].json.amount };
			return name in given ? given[name] : otherwise;
		},
		getCredentials: async (type, index) => ({
			apiKey: items[index].json.key ?? 'enf_cloud_test_0000',
			baseUrl: 'https://api.example.com/',
		}),
		getExecutionCancelSignal: () => undefined,
		addExecutionHints: (hint) => hints.push(hint.message),
		setMetadata: (more) => Object.assign(metadata, more),
		putExecutionToWait: async () => {
			waits = true;
		},
		helpers: {
			async httpRequestWithAuthentication(type, request, { credentialsDecrypted }) {
				sent.push({ type, key: credentialsDecrypted.data.apiKey, ...request });
				const { status = 200, body } = await answer(request, sent.length);
				return { statusCode: status, body };
			},
		},
	};
	const [allowed, stopped] = await new Enforra().execute.call(context);
	return { allowed, stopped, sent, hints, waits, metadata };
}

describe('one action', () => {
	it('runs after a clear yes, and keeps its data', async () => {
		const binary = { file: { data: '', mimeType: 'text/plain' } };
		const { allowed, stopped, sent } = await run({
			items: [{ json: { amount: 40, note: 'x', enforra: 'old' }, binary }],
			answer: says(yes),
		});
		assert.equal(stopped.length, 0);
		assert.deepEqual(
			{ ...allowed[0].json, enforra: allowed[0].json.enforra.run },
			{ amount: 40, note: 'x', enforra: true },
		);
		assert.equal(allowed[0].binary, binary);
		assert.equal(sent[0].url, 'https://api.example.com/v1/decide');
		assert.deepEqual(sent[0].body, {
			agent_key: 'shop',
			tool_name: 'refund_order',
			args_summary: { amount: 40 },
			context: { environment: 'production' },
		});
	});

	for (const [name, body] of Object.entries({
		'a block': { ...yes, decision: 'block', should_execute: false },
		'a block that says it may run': { ...yes, decision: 'block' },
		'an approval that says it may run': { ...person, should_execute: true },
	})) {
		it(`does not run after ${name}`, async () => {
			const { allowed } = await run({
				items: [{ json: { amount: 900 } }],
				answer: says(body),
				options: { waitMinutes: 0 },
			});
			assert.equal(allowed.length, 0);
		});
	}

	for (const [name, body] of Object.entries({
		'an empty answer': {},
		'a web page': '<html></html>',
		'a yes that is a text': { decision: 'allow', should_execute: 'true' },
		'no decision': { should_execute: true },
		'a decision that nobody knows': { ...yes, decision: 'deny' },
		'values that are none': { ...yes, effective_args: null },
		'an approval without its digest': { ...person, approval_binding_digest: undefined },
	})) {
		it(`stops the workflow after ${name}`, () =>
			assert.rejects(run({ items: [{ json: { amount: 900 } }], answer: says(body) })));
	}

	it('names a wrong key, and passes on what the server says', async () => {
		await assert.rejects(run({ answer: says({ status: 401 }, 401) }), /does not know this API key/);
		await assert.rejects(
			fast(() => run({ answer: says({ detail: 'Too many requests' }, 429) })),
			/429\): Too many requests/,
		);
	});

	it('is asked again when Enforra was only busy for a moment', async () => {
		const { allowed, sent } = await fast(() =>
			run({ answer: async (_, n) => (n < 3 ? { status: 503, body: '' } : { body: yes }) }),
		);
		assert.deepEqual([allowed.length, sent.length], [1, 3]);
	});

	it('needs an agent, an action and an environment', async () => {
		for (const nothing of [
			{ agent: undefined },
			{ agent: null },
			{ action: undefined },
			{ action: ' ' },
			{ environment: undefined },
			{ environment: 'prod' },
		]) {
			const answer = async () => assert.fail('Enforra was asked');
			await assert.rejects(run({ answer, parameters: nothing }), /"(Agent|Action|Environment)"/);
		}
	});

	it('only watches when the project only watches, and says so', async () => {
		const { allowed, hints } = await run({
			answer: says({ ...yes, decision: 'block', enforcement_mode: 'observe' }),
		});
		assert.equal(allowed.length, 1);
		assert.match(hints[0], /only watches/);
	});
});

describe('when n8n is told to go on', () => {
	const gone = async () => {
		throw new Error('connect ECONNREFUSED');
	};

	it('stops the workflow by default when Enforra cannot be reached', () =>
		assert.rejects(run({ answer: gone }), /could not be reached/));

	it('sends the item to "Do Not Run", with its data and the reason', async () => {
		const { allowed, stopped } = await run({
			answer: gone,
			settings: { onError: 'continueRegularOutput' },
		});
		assert.equal(allowed.length, 0);
		assert.equal(stopped[0].json.amount, 40);
		assert.match(stopped[0].json.enforra.reason, /could not be reached/);
		assert.equal(stopped[0].error, undefined);
	});

	it('marks the item for the error output when there is one', async () => {
		const { allowed, stopped } = await run({
			answer: gone,
			settings: { onError: 'continueErrorOutput' },
		});
		assert.equal(allowed.length, 0);
		assert.deepEqual(stopped[0].json, { error: 'Enforra could not be reached' });
	});

	it('keeps the words of a wrong expression', async () => {
		const { stopped } = await run({
			items: [
				{
					json: {
						get amount() {
							throw new Error("Referenced node doesn't exist");
						},
					},
				},
			],
			answer: says(yes),
			settings: { onError: 'continueErrorOutput' },
		});
		assert.deepEqual(stopped[0].json, { error: "Referenced node doesn't exist" });
	});

	it('never lets n8n hand the items to "Run", whatever goes wrong', async () => {
		const items = [{ json: { amount: 1 } }, { json: { amount: 2 } }];
		const broken = Object.assign([...items], {
			forEach() {
				throw new Error('something nobody thought of');
			},
		});
		const { allowed, stopped } = await run({
			items: broken,
			answer: says(yes),
			settings: { onError: 'continueRegularOutput' },
		});
		assert.deepEqual([allowed.length, stopped.length], [0, 2]);
		assert.match(stopped[1].json.enforra.reason, /nobody thought of/);
	});

	it('looks at the old setting as well, as n8n does', async () => {
		const { allowed, stopped } = await run({
			answer: gone,
			settings: { continueOnFail: true, onError: 'stopWorkflow' },
		});
		assert.deepEqual([allowed.length, stopped.length], [0, 1]);
	});

	it('refuses "Always Output Data", also together with "Continue"', async () => {
		const settings = { alwaysOutputData: true };
		await assert.rejects(run({ answer: says(yes), settings }), /Always Output Data/);
		const both = await run({
			answer: says(yes),
			settings: { ...settings, onError: 'continueRegularOutput' },
		});
		assert.deepEqual([both.allowed, both.stopped, both.waits, both.sent], [[], [], true, []]);
		// Or a retry of this execution would start behind this node.
		assert.deepEqual(both.metadata, { resumeMode: 'reexecute' });
	});
});

describe('a person', () => {
	const items = [{ json: { amount: 900 } }];
	const paths = (sent) => sent.map(({ method, url }) => `${method} ${url.split('/').pop()}`);

	it('is waited for, and the yes is used once', async () => {
		const { allowed, sent } = await fast(() => run({ items, answer: asks() }));
		assert.equal(allowed[0].json.enforra.reason, 'A person said yes.');
		assert.deepEqual(paths(sent), ['POST decide', 'GET status', 'POST claim']);
	});

	it('is not asked when another item stops the workflow', async () => {
		const answer = async () => assert.fail('Enforra was asked');
		await assert.rejects(run({ items: [...items, { json: {} }], answer }), /"amount" has no value/);
	});

	it('is not asked again and again when n8n would take the item for a failure', async () => {
		const answer = async () => assert.fail('Enforra was asked');
		const failed = [{ json: { amount: 900, error: 'card declined' } }];
		await assert.rejects(
			run({ items: failed, answer, settings: { retryOnFail: true } }),
			/Retry On Fail/,
		);
		const { allowed } = await run({ items: failed, answer: says(yes) });
		assert.equal(allowed.length, 1);
	});

	it('is waited for together with everybody else, and nobody is forgotten', async () => {
		const many = Array.from({ length: 400 }, () => items[0]);
		const { allowed } = await fast(() =>
			run({ items: many, answer: asks(), options: { waitMinutes: 1 } }),
		);
		assert.equal(allowed.length, 400);
	});

	it('may still say yes in the last second', async () => {
		const late = async () => ({
			body: Date.now() < 60_000 ? { approval_status: 'pending' } : approved,
		});
		const { allowed } = await fast(() =>
			run({ items, answer: asks({ status: late }), options: { waitMinutes: 1 } }),
		);
		assert.equal(allowed.length, 1);
	});

	it('does not answer in time', async () => {
		const never = async () => ({ body: { approval_status: 'pending' } });
		for (const waitMinutes of [0, 1]) {
			const { allowed, stopped } = await fast(() =>
				run({ items, answer: asks({ status: never }), options: { waitMinutes } }),
			);
			assert.equal(allowed.length, 0);
			assert.equal(stopped[0].json.enforra.reason, 'Nobody answered in time.');
		}
	});

	it('does not lose a yes because Enforra is busy for a moment', async () => {
		let times = 0;
		const claim = async () => {
			times += 1;
			if (times === 1) throw new Error('timeout of 10000ms exceeded');
			return times === 2 ? { status: 429, body: {} } : { body: { claimed: true } };
		};
		const { allowed } = await fast(() => run({ items, answer: asks({ claim }) }));
		assert.deepEqual([allowed.length, times], [1, 3]);
	});

	it('has not answered yet', async () => {
		for (const call of [
			says({ approval_status: 'pending' }, 200),
			says({}, 429),
			says({}, 502),
			silence,
		]) {
			assert.equal(await look(call, open), undefined);
		}
	});

	it('said no, or the approval is over', async () => {
		assert.equal(
			(await look(says({ approval_status: 'rejected', approved: false }, 200), open)).reason,
			'A person said no.',
		);
		assert.equal((await look(says({ approval_status: 'expired' }, 200), open)).run, false);
	});

	it('said yes to something else', async () => {
		const other = await look(
			says(
				{ approval_status: 'approved', approved: true, approval_binding_digest: 'b'.repeat(64) },
				200,
			),
			open,
		);
		assert.notEqual(other.decision, 'approved');
		assert.equal(other.run, false);
	});

	it('has a yes that was used before', async () => {
		const again = await use(says({ detail: 'Already used' }, 409), open);
		assert.equal(again.run, false);
		assert.match(again.reason, /Already used/);
	});

	it('has a yes that cannot be used, because Enforra is gone', async () => {
		const { run: runs, reason } = await fast(() => use(silence, open));
		assert.equal(runs, false);
		assert.match(reason, /could not be reached/);
	});
});

describe('the key', () => {
	it('is the one of each item, when the credential chooses by item', async () => {
		const { sent } = await run({
			items: ['a', 'b'].map((client) => ({ json: { amount: 1, key: `key of ${client}` } })),
			answer: says(yes),
		});
		assert.deepEqual(
			sent.map(({ type, key }) => [type, key]),
			[
				['enforraApi', 'key of a'],
				['enforraApi', 'key of b'],
			],
		);
	});

	it('is only right when Enforra answers', () => {
		// n8n goes through the rules like this, and is content when none of them fits.
		const { rules } = new EnforraApi().test;
		const verdict = (body) =>
			rules.find(({ properties: { key, value } }) => body?.[key] === value)?.properties.message;
		assert.equal(verdict({ status: 404, detail: 'Runtime event not found.' }), undefined);
		assert.match(verdict({ status: 401 }), /does not know this API key/);
		assert.match(verdict('<html></html>'), /Check the base URL/);
		assert.match(verdict({ ok: true }), /Check the base URL/);
	});
});

describe('a rule that lowers a value', () => {
	const lowered = { ...yes, effective_args: { amount: 100 } };

	it('stops the action, as long as nobody takes the new value', async () => {
		const { answer } = await ask(says(lowered), question);
		assert.equal(answer.run, false);
		assert.match(answer.reason, /Accept Lowered Values/);
	});

	it('hands over the new value when it is taken', async () => {
		const { answer } = await ask(says(lowered), { ...question, takesLowered: true });
		assert.deepEqual([answer.run, answer.args], [true, { amount: 100 }]);
	});

	it('does not mind the order of the fields', async () => {
		const { answer } = await ask(
			says({ ...yes, effective_args: { b: [1, { d: 2, c: 3 }], a: 1 } }),
			{ ...question, args: { a: 1, b: [1, { c: 3, d: 2 }] } },
		);
		assert.equal(answer.run, true);
	});
});

describe('the details', () => {
	it('come in the type that was chosen', () => {
		assert.deepEqual(
			detailsFromFields([
				field('amount', '40', 'number'),
				field('note', 7, 'string'),
				field('paid', 'true', 'boolean'),
				field('tags', '["a"]', 'array'),
			]),
			{ amount: 40, note: '7', paid: true, tags: ['a'] },
		);
	});

	it('are refused when one is missing, wrong or has no name', () => {
		for (const wrong of [
			[],
			[field('', 1, 'number')],
			[field('amount', undefined, 'number')],
			[field('amount', null, 'string')],
			[field('amount', 1, 'number'), field('amount', 2, 'number')],
			[field('customer', { country: undefined }, 'object')],
		]) {
			assert.throws(() => detailsFromFields(wrong));
		}
	});

	it('only have clear numbers', () => {
		for (const value of [
			'',
			'  ',
			[],
			[40],
			false,
			'many',
			'1.500',
			'1e3',
			'0x10',
			NaN,
			Infinity,
			'12345678901234567890',
		]) {
			assert.throws(() => detailsFromFields([field('amount', value, 'number')]), `${value}`);
		}
		for (const [value, number] of [
			[40, 40],
			[1.5, 1.5],
			[' 40.00 ', 40],
			['-3.5', -3.5],
			['0.125', 0.125],
			['1500.125', 1500.125],
		]) {
			assert.deepEqual(detailsFromFields([field('amount', value, 'number')]), { amount: number });
		}
		assert.throws(() => detailsFromFields([field('paid', [], 'boolean')]));
	});

	it('are refused as JSON when they are no object', () => {
		for (const wrong of ['[1]', '{', 'null', '', 4]) assert.throws(() => detailsFromJson(wrong));
		assert.deepEqual(detailsFromJson('{"amount": 40}'), { amount: 40 });
	});

	it('are refused as JSON when a value is missing, and it is named', () => {
		assert.throws(
			() => detailsFromJson({ amount: 40, customer: { country: undefined } }),
			/"country" has no value/,
		);
		assert.throws(() => detailsFromJson({ amount: null }), /"amount" has no value/);
		assert.throws(() => detailsFromJson({ amount: NaN }), /"amount" has no value/);
	});

	it('cannot be changed by a value: JSON is fixed, or one expression', () => {
		for (const written of [
			'={ "amount": {{ $json.amount }}, "order": "{{ $json.order }}" }',
			'={{ "{" }}"amount": 1, "order": "{{ $json.order }}"}',
			'={{ $json.one }}{{ $json.other }}',
			'{ "amount": "{{ $json.amount }}" }',
		]) {
			assert.throws(() => refuseMixedJson(written), /one expression/);
		}
		for (const written of [
			'{ "amount": 40 }',
			'={ "amount": 40 }',
			'={{ { "amount": $json.amount } }}',
			'={{ JSON.stringify($json) }}\n',
			{ amount: 40 },
		]) {
			refuseMixedJson(written);
		}
	});

	it('are read as they stand in the node', () =>
		assert.rejects(
			run({ answer: says(yes), parameters: { written: '={ "amount": {{ $json.amount }} }' } }),
			/one expression/,
		));

	it('never touch what every object has', () => {
		detailsFromFields([field('__proto__', '{"run": true}', 'object')]);
		assert.equal({}.run, undefined);
	});
});
