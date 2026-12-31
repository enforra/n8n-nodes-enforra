import type { IDataObject, IHttpRequestMethods } from 'n8n-workflow';
import { OperationalError } from 'n8n-workflow';

/** One call to Enforra. It comes back with the status and the answer, and only throws when there is no answer at all. */
export type Call = (
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject,
) => Promise<{ status: number; body: unknown }>;

export interface Question extends IDataObject {
	agent: string;
	tool: string;
	environment: string;
	args: IDataObject;
	/** Whether the next step takes its values from the answer, so that a rule may lower one. */
	takesLowered: boolean;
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

const DIGEST = /^[a-f0-9]{64}$/;

function record(value: unknown): IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as IDataObject)
		: {};
}

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** What went wrong, in a sentence that helps. */
function problem(status: number, body: unknown): string {
	if (status === 401) return 'Enforra does not know this API key. Check the credential.';
	const detail = text(record(body).detail);
	return `Enforra answered with an error (${status})${detail === '' ? '' : `: ${detail}`}`;
}

/** Asks Enforra about one action. Everything that is not a clear yes comes back with `run: false`, or throws. */
export async function ask(
	call: Call,
	question: Question,
): Promise<{ answer: Answer; open?: Open }> {
	const { status, body } = await call('POST', '/v1/decide', {
		agent_key: question.agent,
		tool_name: question.tool,
		args_summary: question.args,
		context: { environment: question.environment },
	});
	if (status < 200 || status > 299) throw new OperationalError(problem(status, body));

	const said = record(body);
	const decision = text(said.decision);
	if (decision === '' || typeof said.should_execute !== 'boolean') {
		throw new OperationalError(
			'Enforra answered with something that is no decision. Check the base URL.',
		);
	}

	const args = said.effective_args === undefined ? question.args : record(said.effective_args);
	const lowered = !question.takesLowered && !same(args, question.args);
	const answer: Answer = {
		// `require_approval` never runs before a person said yes, whatever else stands in the answer.
		run: said.should_execute && decision !== 'require_approval' && decision !== 'block' && !lowered,
		decision,
		reason: lowered
			? 'A rule lowers a value here. Take the values from enforra.args in your next step, and switch on "Accept Lowered Values".'
			: text(said.reason),
		args,
		eventId: text(said.runtime_event_id),
		mode: text(said.enforcement_mode) || 'enforce',
	};
	if (lowered) return { answer };
	// A project that only watches lets the call run, and asks nobody.
	if (said.should_execute && answer.mode === 'observe') return { answer: { ...answer, run: true } };
	if (decision !== 'require_approval') return { answer };

	const digest = text(said.approval_binding_digest);
	if (!DIGEST.test(digest) || answer.eventId === '') {
		throw new OperationalError('Enforra wants a person to approve this, but did not say how');
	}
	return { answer, open: { answer, digest } };
}

/** Whether a person has answered: `undefined` as long as nobody has. */
export async function look(call: Call, { answer, digest }: Open): Promise<Answer | undefined> {
	let given;
	try {
		given = await call('GET', `/v1/decide/${encodeURIComponent(answer.eventId)}/status`);
	} catch {
		return undefined; // One look that fails ends nothing. The next one follows in a few seconds.
	}
	if (given.status === 429 || given.status >= 500) return undefined;
	if (given.status !== 200) throw new OperationalError(problem(given.status, given.body));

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

/** Uses the yes of a person. That works once, so the same yes never runs an action twice. */
export async function use(call: Call, { answer, digest }: Open): Promise<Answer> {
	const { status, body } = await call(
		'POST',
		`/v1/decide/${encodeURIComponent(answer.eventId)}/claim`,
		{ approval_binding_digest: digest },
	);
	if (status === 200 && record(body).claimed === true) {
		return { ...answer, run: true, decision: 'approved', reason: 'A person said yes.' };
	}
	return { ...answer, reason: `The approval could not be used. ${problem(status, body)}` };
}
