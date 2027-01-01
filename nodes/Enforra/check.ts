import type { IDataObject, IHttpRequestMethods } from 'n8n-workflow';
import { OperationalError, sleep } from 'n8n-workflow';

/** What came back. The status is 0 when nothing did, and the detail is then what the network said. */
export interface Given {
	status: number;
	body: unknown;
}

/** One call to Enforra. It never throws. */
export type Call = (
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject,
) => Promise<Given>;

export interface Question {
	agent: string;
	tool: string;
	environment: string;
	args: IDataObject;
	/** Whether the next step takes its values from the answer, so that a rule may lower one. */
	takesLowered: boolean;
}

/** What the next steps find under `enforra`. `run` is only true when Enforra, and where needed a person, said yes. */
export interface Answer extends IDataObject {
	run: boolean;
	decision: string;
	reason: string;
	args: IDataObject;
	eventId: string;
	mode: string;
}

/** An answer that still needs a person. */
export interface Open {
	answer: Answer;
	digest: string;
}

const MAY_RUN = ['allow', 'log_only'];
const DECISIONS = [...MAY_RUN, 'block', 'require_approval'];
const DIGEST = /^[a-f0-9]{64}$/;

/** Enforra is busy, or just starts again. A little later it answers. */
const BUSY = [429, 502, 503, 504];
const NOTHING = 0;
/** Together a bit more than a minute, because Enforra counts by the minute how much a key asks. */
const PAUSES = [1_000, 3_000, 6_000, 10_000, 20_000, 25_000];

function isRecord(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): IDataObject {
	return isRecord(value) ? value : {};
}

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** The same data, whatever the order of its fields. */
function same(one: unknown, other: unknown): boolean {
	if (typeof one !== 'object' || one === null || typeof other !== 'object' || other === null) {
		return one === other;
	}
	if (Array.isArray(one) !== Array.isArray(other)) return false;
	const [left, right] = [Object.entries(one), new Map(Object.entries(other))];
	return (
		left.length === right.size &&
		left.every(([name, value]) => right.has(name) && same(value, right.get(name)))
	);
}

/** What went wrong, in a sentence that helps. */
function problem({ status, body }: Given): string {
	if (status === NOTHING) return 'Enforra could not be reached';
	if (status === 401) return 'Enforra does not know this API key. Check the credential.';
	const detail = text(record(body).detail);
	return `Enforra answered with an error (${status})${detail === '' ? '' : `: ${detail}`}`;
}

/** What the network said goes next to our sentence, because n8n replaces a message that has a code such as ECONNREFUSED. */
function failure(given: Given): OperationalError {
	const extra = given.status === NOTHING ? { detail: text(record(given.body).detail) } : {};
	return new OperationalError(problem(given), { extra });
}

/** Calls again for about a minute, as long as one of these answers comes back. */
async function patiently(call: () => Promise<Given>, again: number[]): Promise<Given> {
	for (const pause of PAUSES) {
		const given = await call();
		if (!again.includes(given.status)) return given;
		await sleep(pause);
	}
	return await call();
}

/** Asks Enforra about one action. Everything that is not a clear yes comes back with `run: false`, or throws. */
export async function ask(
	call: Call,
	question: Question,
): Promise<{ answer: Answer; open?: Open }> {
	const given = await patiently(
		async () =>
			await call('POST', '/v1/decide', {
				agent_key: question.agent,
				tool_name: question.tool,
				args_summary: question.args,
				context: { environment: question.environment },
			}),
		BUSY,
	);
	if (given.status < 200 || given.status > 299) throw failure(given);

	const said = record(given.body);
	const decision = text(said.decision);
	const args = said.effective_args === undefined ? question.args : said.effective_args;
	if (
		!DECISIONS.includes(decision) ||
		typeof said.should_execute !== 'boolean' ||
		!isRecord(args)
	) {
		throw new OperationalError(
			'Enforra answered with something that is no decision. Check the base URL.',
		);
	}

	const mode = text(said.enforcement_mode) || 'enforce';
	const lowered = !question.takesLowered && !same(args, question.args);
	const answer: Answer = {
		// A project that only watches lets every call run, and asks nobody. Otherwise, `require_approval` never runs
		// before a person said yes, whatever else stands in the answer.
		run: said.should_execute && !lowered && (mode === 'observe' || MAY_RUN.includes(decision)),
		decision,
		reason: lowered
			? 'A rule lowers a value here. Take the values from enforra.args in your next step, and switch on "Accept Lowered Values".'
			: text(said.reason),
		args,
		eventId: text(said.runtime_event_id),
		mode,
	};
	if (answer.run || lowered || decision !== 'require_approval') return { answer };

	const digest = text(said.approval_binding_digest);
	if (!DIGEST.test(digest) || answer.eventId === '') {
		throw new OperationalError('Enforra wants a person to approve this, but did not say how');
	}
	return { answer, open: { answer, digest } };
}

/** Whether a person has answered: `undefined` as long as nobody has. */
export async function look(call: Call, { answer, digest }: Open): Promise<Answer | undefined> {
	const given = await call('GET', `/v1/decide/${encodeURIComponent(answer.eventId)}/status`);
	// One look that fails ends nothing. The next one follows in a few seconds.
	if (given.status === NOTHING || given.status === 429 || given.status >= 500) return undefined;
	if (given.status !== 200) throw failure(given);

	const said = record(given.body);
	const state = text(said.approval_status);
	if (state === 'pending') return undefined;
	if (said.approved === true && said.approval_binding_digest === digest) {
		return { ...answer, decision: 'approved', reason: 'A person said yes.' };
	}
	return {
		...answer,
		reason:
			state === 'rejected'
				? 'A person said no.'
				: `The approval cannot be used (${state || 'unknown'}).`,
	};
}

/**
 * Uses the yes of a person. Enforra takes each yes only once, so asking again when nothing came back is safe:
 * at worst the yes counts as used, and the step does not run.
 */
export async function use(call: Call, { answer, digest }: Open): Promise<Answer> {
	const path = `/v1/decide/${encodeURIComponent(answer.eventId)}/claim`;
	const given = await patiently(
		async () => await call('POST', path, { approval_binding_digest: digest }),
		[NOTHING, 500, ...BUSY],
	);
	if (given.status === 200 && record(given.body).claimed === true) {
		return { ...answer, run: true, decision: 'approved', reason: 'A person said yes.' };
	}
	return {
		...answer,
		reason: `A person said yes, but the approval could not be used. ${problem(given)}`,
	};
}
