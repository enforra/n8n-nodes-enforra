import type {
	IDataObject,
	IExecuteFunctions,
	INode,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import {
	NodeConnectionTypes,
	NodeOperationError,
	OperationalError,
	sleep,
	WAIT_INDEFINITELY,
} from 'n8n-workflow';

import type { Answer, Open } from './check';
import { ask, look, use } from './check';
import type { Ready } from './settings';
import { read, refuseToAskAgain } from './settings';

const LOOK_EVERY_MS = 5_000;
/** Many people at once are looked at more slowly, so that Enforra does not get too many questions. */
const PER_LOOK_MS = 200;

/** An item that waits for a person. */
interface Waiting extends Ready {
	open: Open;
	/** Until when the person may answer. */
	until: number;
}

function noDecision(reason: string): Answer {
	return { run: false, decision: 'none', reason, args: {}, eventId: '', mode: '' };
}

function stopped(node: INode, error: Error, itemIndex?: number): NodeOperationError {
	const detail = error instanceof OperationalError ? (error.extra?.detail ?? '') : '';
	return new NodeOperationError(node, error.message, {
		itemIndex,
		description: `Without a decision, the next step does not run. ${detail as string}`.trim(),
	});
}

function stopWhenCancelled(context: IExecuteFunctions): void {
	if (context.getExecutionCancelSignal()?.aborted === true) {
		throw new OperationalError('The workflow was stopped while a person was asked');
	}
}

/**
 * With "Always Output Data", n8n puts an empty item on the first output when nothing may run, and the next step starts.
 * So this node refuses to work then. When the workflow is told to go on after an error, it has to wait here instead.
 */
async function refuseAlwaysOutputData(context: IExecuteFunctions, goesOn: boolean): Promise<void> {
	const message = 'Switch off "Always Output Data" in the settings of this node';
	const description = 'With it, n8n starts the next step even when Enforra stopped every action.';
	if (!goesOn) throw new NodeOperationError(context.getNode(), message, { description });
	context.addExecutionHints({ message: `${message}. ${description}`, location: 'outputPane' });
	await context.putExecutionToWait(WAIT_INDEFINITELY);
	// Whoever retries this execution starts with this node again, and not with the step behind it.
	context.setMetadata({ resumeMode: 'reexecute' });
}

/** Looks every few seconds until everybody has answered or the time is over. Returns the items with a yes. */
async function waitForPeople(
	context: IExecuteFunctions,
	everybody: Waiting[],
	said: (one: Waiting, answer: Answer) => void,
	failed: (one: Waiting, error: Error) => void,
): Promise<Waiting[]> {
	const approved: Waiting[] = [];
	let waiting = everybody;
	// Everybody waits together, so ten approvals do not take ten times as long.
	while (waiting.length > 0) {
		const last = waiting.reduce((most, { until }) => Math.max(most, until), 0);
		const pause = Math.max(LOOK_EVERY_MS, waiting.length * PER_LOOK_MS);
		await sleep(Math.max(0, Math.min(pause, last - Date.now())));
		stopWhenCancelled(context);
		const still: Waiting[] = [];
		for (const one of waiting) {
			// When the time is over, there is one last look: the yes may have come a moment ago.
			const isLast = Date.now() >= one.until;
			try {
				const answer = await look(one.call, one.open);
				if (answer?.decision === 'approved') approved.push(one);
				else if (answer !== undefined) said(one, answer);
				else if (!isLast) still.push(one);
			} catch (error) {
				failed(one, error);
			}
		}
		waiting = still;
	}
	return approved;
}

/** Checks all items, and returns an answer for each. */
async function check(
	context: IExecuteFunctions,
	items: INodeExecutionData[],
	goesOn: boolean,
): Promise<Map<number, Answer>> {
	const node = context.getNode();
	const answers = new Map<number, Answer>();
	/** Without a decision nothing runs: the workflow stops, or the item leaves without a yes. */
	const failed = ({ itemIndex }: { itemIndex: number }, error: Error): void => {
		if (!goesOn) throw stopped(node, error, itemIndex);
		answers.set(itemIndex, noDecision(error.message));
	};

	// First all items are read. So nobody is asked about one item when another one stops the workflow.
	const ready: Ready[] = [];
	for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
		try {
			refuseToAskAgain(items[itemIndex].json, node.retryOnFail === true);
			ready.push(await read(context, itemIndex));
		} catch (error) {
			failed({ itemIndex }, error);
		}
	}

	const waiting: Waiting[] = [];
	for (const one of ready) {
		try {
			const { answer, open } = await ask(one.call, one.question);
			// Who waits for a person has this answer until there is a better one.
			const late = { ...answer, reason: 'Nobody answered in time.' };
			answers.set(one.itemIndex, open === undefined ? answer : late);
			if (open !== undefined && one.minutes > 0) {
				waiting.push({ ...one, open, until: Date.now() + one.minutes * 60_000 });
			}
		} catch (error) {
			failed(one, error);
		}
	}

	const approved = await waitForPeople(
		context,
		waiting,
		({ itemIndex }, answer) => answers.set(itemIndex, answer),
		failed,
	);
	// A yes is used right before the next step starts, and only once.
	for (const { itemIndex, call, open } of approved) {
		stopWhenCancelled(context);
		answers.set(itemIndex, await use(call, open));
	}
	return answers;
}

/** The item with its data and the answer. */
function leave(
	{ json, binary }: INodeExecutionData,
	item: number,
	answer: Answer,
	node: INode,
): INodeExecutionData {
	// n8n sends such an item to the error output, together with the data that it came with.
	if (answer.decision === 'none' && node.onError === 'continueErrorOutput') {
		return { json: { error: answer.reason }, pairedItem: { item } };
	}
	return {
		json: { ...json, enforra: answer as IDataObject },
		...(binary === undefined ? {} : { binary }),
		pairedItem: { item },
	};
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
				default: '={{ { "amount": $json.amount } }}',
				required: true,
				displayOptions: { show: { specifyDetails: ['json'] } },
				description:
					'What your rules have to know, as one expression or as fixed JSON. Leave out passwords, keys and the text of messages.',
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
							'How long the workflow waits when your rules ask a person. Without an answer, the action does not run.',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const node = this.getNode();
		// n8n itself looks at the old and at the new setting, so this node does too.
		const goesOn = this.continueOnFail() || node.continueOnFail === true;
		const run: INodeExecutionData[] = [];
		const doNotRun: INodeExecutionData[] = [];
		try {
			if (node.alwaysOutputData === true) {
				await refuseAlwaysOutputData(this, goesOn);
				return [[], []];
			}
			const answers = await check(this, items, goesOn);
			items.forEach((item, index) => {
				const answer = answers.get(index) ?? noDecision('Enforra was not asked');
				(answer.run ? run : doNotRun).push(leave(item, index, answer, node));
			});
			if ([...answers.values()].some(({ mode }) => mode === 'observe')) {
				this.addExecutionHints({
					message:
						'This Enforra project only watches. Nothing is stopped until you switch it to Enforce.',
					location: 'outputPane',
				});
			}
			return [run, doNotRun];
		} catch (error) {
			if (!goesOn) throw error instanceof NodeOperationError ? error : stopped(node, error);
			// When a node fails and the workflow goes on, n8n hands all items to the first output. That is "Run" here.
			const answer = noDecision(error.message);
			return [[], items.map((item, index) => leave(item, index, answer, node))];
		}
	}
}
