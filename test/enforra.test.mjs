// The node with a made-up Enforra and a made-up n8n around it. What it promises: nothing runs without a clear yes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { Enforra } = require('../dist/nodes/Enforra/Enforra.node.js');
const { ask, look, use } = require('../dist/nodes/Enforra/check.js');
const { detailsFromFields, detailsFromJson } = require('../dist/nodes/Enforra/details.js');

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
const field = (name, value, type) => ({ name, value, type });

const { open } = await ask(says(person), question);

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
		getNodeParameter: (name, index, otherwise) =>
			name === 'options'
				? options
				: name === 'detailsJson'
					? (given.detailsJson ?? { amount: items[index].json.amount })
					: (given[name] ?? otherwise),
		getCredentials: async () => ({
			apiKey: 'enf_cloud_test_0000',
			baseUrl: 'https://api.example.com/',
		}),
		getExecutionCancelSignal: () => undefined,
		addExecutionHints: (hint) => hints.push(hint.message),
		putExecutionToWait: async () => {
			waits = true;
		},
		helpers: {
			async httpRequestWithAuthentication(credential, request) {
				sent.push({ credential, ...request });
				const { status = 200, body } = await answer(request, sent.length);
				return { statusCode: status, body };
			},
		},
	};
	const [allowed, stopped] = await new Enforra().execute.call(context);
	return { allowed, stopped, sent, hints, waits };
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
		'an approval without its digest': { ...person, approval_binding_digest: undefined },
	})) {
		it(`stops the workflow after ${name}`, () =>
			assert.rejects(run({ items: [{ json: { amount: 900 } }], answer: says(body) })));
	}

	it('names a wrong key, and passes on what the server says', async () => {
		await assert.rejects(run({ answer: says({ status: 401 }, 401) }), /does not know this API key/);
		await assert.rejects(
			run({ answer: says({ detail: 'Too many requests' }, 429) }),
			/429\): Too many requests/,
		);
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
		assert.ok(stopped[0].error);
	});

	it('refuses "Always Output Data", also together with "Continue"', async () => {
		const settings = { alwaysOutputData: true };
		await assert.rejects(run({ answer: says(yes), settings }), /Always Output Data/);
		const both = await run({
			answer: says(yes),
			settings: { ...settings, onError: 'continueRegularOutput' },
		});
		assert.deepEqual([both.allowed, both.stopped, both.waits, both.sent], [[], [], true, []]);
	});
});

describe('a person', () => {
	it('is waited for, and the yes is used once', async () => {
		const { allowed, sent } = await run({
			items: [{ json: { amount: 900 } }],
			options: { waitMinutes: 1 },
			answer: async ({ method, url }) =>
				url.endsWith('/decide')
					? { body: person }
					: method === 'GET'
						? {
								body: {
									approval_status: 'approved',
									approved: true,
									approval_binding_digest: DIGEST,
								},
							}
						: { body: { claimed: true } },
		});
		assert.equal(allowed[0].json.enforra.reason, 'A person said yes.');
		assert.deepEqual(
			sent.map(({ method, url }) => `${method} ${url.split('/').pop()}`),
			['POST decide', 'GET status', 'POST claim'],
		);
	});

	it('has not answered yet', async () => {
		for (const call of [
			says({ approval_status: 'pending' }, 200),
			says({}, 429),
			says({}, 502),
			async () => {
				throw new Error('timeout');
			},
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
			[field('amount', 'many', 'number')],
		]) {
			assert.throws(() => detailsFromFields(wrong));
		}
	});

	it('are refused as JSON when they are no object', () => {
		for (const wrong of ['[1]', '{', 'null', 4]) assert.throws(() => detailsFromJson(wrong));
		assert.deepEqual(detailsFromJson('{"amount": 40}'), { amount: 40 });
	});

	it('never touch what every object has', () => {
		detailsFromFields([field('__proto__', '{"run": true}', 'object')]);
		assert.equal({}.run, undefined);
	});
});
