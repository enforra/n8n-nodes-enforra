import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import {
	NodeConnectionTypes,
	NodeOperationError,
	OperationalError,
	sleep,
	UserError,
	WAIT_INDEFINITELY,
} from 'n8n-workflow';

import type { Answer, Call, Open, Question } from './check';
import { ask, look, use } from './check';
import type { Assignment } from './details';
import { detailsFromFields, detailsFromJson } from './details';

const LOOK_EVERY_MS = 5_000;
const NAMES = {
	agent: /^[a-zA-Z0-9_-]{1,128}$/,
	action: /^[a-zA-Z0-9._:-]{1,128}$/,
};

/** An item that waits for its answer, or for a person. */
interface Asked {
	itemIndex: number;
	answer: Answer;
	open?: Open;
	/** Until when a person may answer. */
	until: number;
}

function caller(context: IExecuteFunctions, baseUrl: string): Call {
	return async (method, path, body) => {
		const response = (await context.helpers.httpRequestWithAuthentication.call(
			context,
			'enforraApi',
			{
				method,
				url: `${baseUrl}${path}`,
				...(body === undefined ? {} : { body }),
				// We know what to do when a rule lowers a value. Without this, Enforra stops every action with such a rule.
				headers: { 'X-Enforra-Constraint-Version': '1' },
				json: true,
				timeout: 10_000,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			},
		)) as { statusCode: number; body: unknown };
		return { status: response.statusCode, body: response.body };
	};
}

function detailsOf(context: IExecuteFunctions, itemIndex: number): IDataObject {
	const how = context.getNodeParameter('specifyDetails', itemIndex);
	if (how === 'none') return {};
	if (how === 'json') return detailsFromJson(context.getNodeParameter('detailsJson', itemIndex));
	const given = context.getNodeParameter('details', itemIndex, {}) as {
		assignments?: Assignment[];
	};
	return detailsFromFields(given.assignments ?? []);
}

function questionOf(
	context: IExecuteFunctions,
	itemIndex: number,
	takesLowered: boolean,
): Question {
	const agent = String(context.getNodeParameter('agent', itemIndex)).trim();
	const tool = String(context.getNodeParameter('action', itemIndex)).trim();
	if (!NAMES.agent.test(agent)) {
		throw new UserError('"Agent" may only have letters, numbers, hyphens and underscores');
	}
	if (!NAMES.action.test(tool)) {
		throw new UserError(
			'"Action" may only have letters, numbers, dots, colons, hyphens and underscores',
		);
	}
	return {
		agent,
		tool,
		environment: context.getNodeParameter('environment', itemIndex) as string,
		args: detailsOf(context, itemIndex),
		takesLowered,
	};
}

function tooLate(answer: Answer): Answer {
	return { ...answer, reason: 'Nobody answered in time.' };
}

/** Our own sentences are for people to read. Everything else, such as no network, becomes one of them. */
function whatWentWrong(error: Error): { message: string; description: string } {
	const ours = [OperationalError, UserError, NodeOperationError].some(
		(kind) => error instanceof kind,
	);
	const description = 'Without a decision, the next step does not run.';
	return ours
		? { message: error.message, description }
		: { message: 'Enforra could not be reached', description: `${description} ${error.message}` };
}

export class Enforra implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Enforra',
		name: 'enforra',
		icon: { light: 'file:enforra.svg', dark: 'file:enforra.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{$parameter["action"]}}',
		description:
			'Check an action before it happens: your rules let it run, stop it or ask a person',
		defaults: { name: 'Enforra' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main, NodeConnectionTypes.Main],
		outputNames: ['Run', 'Do Not Run'],
		// A check that the model may leave out is none. So this node stands in front of an action, and is no tool.
		usableAsTool: undefined,
		credentials: [{ name: 'enforraApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Check',
						value: 'check',
						description: 'Ask whether the next step may run',
						action: 'Check an action before it runs',
					},
				],
				default: 'check',
			},
			{
				displayName: 'Agent',
				name: 'agent',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. support-agent',
				description: 'The name of this agent or workflow in Enforra',
			},
			{
				displayName: 'Action',
				name: 'action',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. refund_order',
				description:
					'What the next step does. Always use the same name, because your rules look for it.',
			},
			{
				displayName: 'Environment',
				name: 'environment',
				type: 'options',
				options: [
					{ name: 'Development', value: 'development' },
					{ name: 'Production', value: 'production' },
					{ name: 'Staging', value: 'staging' },
				],
				default: 'production',
				required: true,
				description: 'Your rules can differ for each environment',
			},
			{
				displayName: 'Specify Details',
				name: 'specifyDetails',
				type: 'options',
				options: [
					{ name: 'No Details', value: 'none' },
					{ name: 'Using Fields Below', value: 'fields' },
					{ name: 'Using JSON', value: 'json' },
				],
				default: 'fields',
				required: true,
				description: 'How to give the details that your rules look at',
			},
			{
				displayName: 'Details',
				name: 'details',
				type: 'assignmentCollection',
				default: {},
				required: true,
				displayOptions: { show: { specifyDetails: ['fields'] } },
				description:
					'What your rules have to know, such as the amount. Leave out passwords, keys and the text of messages.',
			},
			{
				displayName: 'Details',
				name: 'detailsJson',
				type: 'json',
				default: '{\n  "amount": 40\n}',
				required: true,
				displayOptions: { show: { specifyDetails: ['json'] } },
				description:
					'What your rules have to know, as a JSON object. Leave out passwords, keys and the text of messages.',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Accept Lowered Values',
						name: 'acceptLoweredValues',
						type: 'boolean',
						default: false,
						description:
							'Whether your next step takes its values from enforra.args. A rule can lower a value, such as an amount. When this is off, an action with a lowered value is stopped.',
					},
					{
						displayName: 'Wait for a Person (Minutes)',
						name: 'waitMinutes',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 60 },
						default: 10,
						description:
							'How long to wait for an answer when your rules ask a person. Without an answer, the action does not run.',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const node = this.getNode();
		const goesOnAfterErrors = this.continueOnFail();

		// With this setting, n8n puts an empty item on the first output when nothing may run. The next step would run with it.
		if (node.alwaysOutputData === true) {
			const message = 'Switch off "Always Output Data" in the settings of this node';
			const description =
				'With it, n8n starts the next step even when Enforra stopped every action.';
			// With "On Error: Continue", n8n would go on after an error as well. So the workflow waits here instead.
			if (goesOnAfterErrors) {
				this.addExecutionHints({ message: `${message}. ${description}`, location: 'outputPane' });
				await this.putExecutionToWait(WAIT_INDEFINITELY);
				return [[], []];
			}
			throw new NodeOperationError(node, message, { description });
		}

		const run: INodeExecutionData[] = [];
		const doNotRun: INodeExecutionData[] = [];
		const put = ({ itemIndex, answer }: Asked): void => {
			const { json, binary } = items[itemIndex];
			(answer.run ? run : doNotRun).push({
				json: { ...json, enforra: answer as IDataObject },
				...(binary === undefined ? {} : { binary }),
				pairedItem: { item: itemIndex },
			});
		};
		/** Without a decision, nothing runs: the workflow stops, or the item leaves through the second output. */
		const noDecision = (itemIndex: number, error: Error): void => {
			const { message, description } = whatWentWrong(error);
			const wrapped = new NodeOperationError(node, message, { itemIndex, description });
			if (!goesOnAfterErrors) throw wrapped;
			const { json, binary } = items[itemIndex];
			doNotRun.push({
				json: {
					...json,
					enforra: {
						run: false,
						decision: 'none',
						reason: message,
						args: {},
						eventId: '',
						mode: '',
					},
				},
				...(binary === undefined ? {} : { binary }),
				// Only for the error output. Anywhere else, n8n would throw away the data of the item for it.
				...(node.onError === 'continueErrorOutput' ? { error: wrapped } : {}),
				pairedItem: { item: itemIndex },
			});
		};

		const asked: Asked[] = [];
		let call: Call | undefined;
		let watches = false;
		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const options = this.getNodeParameter('options', itemIndex, {}) as {
					acceptLoweredValues?: boolean;
					waitMinutes?: number;
				};
				if (call === undefined) {
					const { baseUrl } = await this.getCredentials('enforraApi', itemIndex);
					call = caller(this, String(baseUrl).replace(/\/+$/, ''));
				}
				const question = questionOf(this, itemIndex, options.acceptLoweredValues === true);
				const { answer, open } = await ask(call, question);
				const minutes = Math.min(60, Math.max(0, Number(options.waitMinutes ?? 10) || 0));
				asked.push({ itemIndex, answer, open, until: Date.now() + minutes * 60_000 });
				watches ||= answer.mode === 'observe';
			} catch (error) {
				noDecision(itemIndex, error as Error);
			}
		}

		// Everybody who waits for a person waits together, so ten approvals do not take ten times as long.
		let waiting = asked.filter(({ open }) => open !== undefined);
		const approved: Asked[] = [];
		const failed = new Set<Asked>();
		while (waiting.length > 0) {
			const last = Math.max(...waiting.map(({ until }) => until));
			if (last <= Date.now()) break;
			await sleep(Math.min(Math.max(LOOK_EVERY_MS, waiting.length * 500), last - Date.now()));
			if (this.getExecutionCancelSignal()?.aborted === true) {
				throw new NodeOperationError(node, 'The workflow was stopped while a person was asked');
			}
			const still: Asked[] = [];
			for (const one of waiting) {
				if (one.until + LOOK_EVERY_MS < Date.now()) {
					one.answer = tooLate(one.answer);
					continue;
				}
				try {
					const answer = await look(call as Call, one.open as Open);
					if (answer === undefined) still.push(one);
					else if (answer.decision === 'approved') approved.push(one);
					else one.answer = answer;
				} catch (error) {
					failed.add(one);
					noDecision(one.itemIndex, error as Error);
				}
			}
			waiting = still;
		}
		for (const one of waiting) one.answer = tooLate(one.answer);

		// A yes is used right before the next step starts, and only once.
		for (const one of approved) {
			try {
				one.answer = await use(call as Call, one.open as Open);
			} catch (error) {
				failed.add(one);
				noDecision(one.itemIndex, error as Error);
			}
		}

		asked.filter((one) => !failed.has(one)).forEach(put);
		if (watches) {
			this.addExecutionHints({
				message:
					'This Enforra project only watches. Nothing is stopped until you switch it to Enforce.',
				location: 'outputPane',
			});
		}
		return [run, doNotRun];
	}
}
