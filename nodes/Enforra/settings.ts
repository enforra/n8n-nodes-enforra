import type { ICredentialDataDecryptedObject, IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { UserError } from 'n8n-workflow';

import type { Call, Question } from './check';
import type { Assignment } from './details';
import { detailsFromFields, detailsFromJson, refuseMixedJson } from './details';

const AGENT = /^[a-zA-Z0-9_-]{1,128}$/;
const ACTION = /^[a-zA-Z0-9._:-]{1,128}$/;
const ENVIRONMENTS = ['development', 'production', 'staging'];
const MOST_MINUTES = 60;

/** One item with everything that Enforra needs to know about it. */
export interface Ready {
	itemIndex: number;
	call: Call;
	question: Question;
	/** How long a person may take to answer. */
	minutes: number;
}

/** Calls Enforra with the key of this item. An expression in the credential can choose another one for each item. */
function caller(context: IExecuteFunctions, data: ICredentialDataDecryptedObject): Call {
	const baseUrl = String(data.baseUrl).replace(/\/+$/, '');
	return async (method, path, body) => {
		try {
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
					disableFollowRedirect: true,
				},
				{ credentialsDecrypted: { id: '', name: '', type: 'enforraApi', data } },
			)) as { statusCode: number; body: unknown };
			return { status: response.statusCode, body: response.body };
		} catch (error) {
			// Only the sentence goes on. The error itself holds the whole request, with the key.
			return { status: 0, body: { detail: error.message } };
		}
	};
}

/** A name that is not there must never become the word "undefined": no rule looks for that. */
function nameOf(
	context: IExecuteFunctions,
	itemIndex: number,
	parameter: string,
	{ allowed, rule }: { allowed: RegExp; rule: string },
): string {
	const given = context.getNodeParameter(parameter, itemIndex) as unknown;
	const name = typeof given === 'string' ? given.trim() : '';
	if (!allowed.test(name)) throw new UserError(rule);
	return name;
}

function environmentOf(context: IExecuteFunctions, itemIndex: number): string {
	const environment = context.getNodeParameter('environment', itemIndex) as unknown;
	if (typeof environment !== 'string' || !ENVIRONMENTS.includes(environment)) {
		throw new UserError('"Environment" has to be development, production or staging');
	}
	return environment;
}

function detailsOf(context: IExecuteFunctions, itemIndex: number): IDataObject {
	const how = context.getNodeParameter('specifyDetails', itemIndex) as unknown;
	if (how === 'none') return {};
	if (how === 'json') {
		refuseMixedJson(
			context.getNodeParameter('detailsJson', itemIndex, '', { rawExpressions: true }),
		);
		return detailsFromJson(context.getNodeParameter('detailsJson', itemIndex));
	}
	const { assignments = [] } = context.getNodeParameter('details', itemIndex, {}) as {
		assignments?: Assignment[];
	};
	return detailsFromFields(assignments);
}

/** n8n takes an item with a field "error" for a failure of this node, and would ask the same person again and again. */
export function refuseToAskAgain({ error }: IDataObject, triesAgain: boolean): void {
	if (triesAgain && error !== undefined && error !== null && error !== false) {
		throw new UserError(
			'Switch off "Retry On Fail" in the settings of this node, or remove the field "error" from the item',
		);
	}
}

/** Reads everything that an item needs, and refuses what is not clear. Nobody is asked before all items are read. */
export async function read(context: IExecuteFunctions, itemIndex: number): Promise<Ready> {
	const options = context.getNodeParameter('options', itemIndex, {}) as {
		acceptLoweredValues?: boolean;
		waitMinutes?: number;
	};
	const minutes = Number(options.waitMinutes ?? 10);
	if (!Number.isFinite(minutes)) {
		throw new UserError('"Wait for a Person" has to be a number of minutes');
	}
	const question: Question = {
		agent: nameOf(context, itemIndex, 'agent', {
			allowed: AGENT,
			rule: '"Agent" needs a name, with only letters, numbers, hyphens and underscores',
		}),
		tool: nameOf(context, itemIndex, 'action', {
			allowed: ACTION,
			rule: '"Action" needs a name, with only letters, numbers, dots, colons, hyphens and underscores',
		}),
		environment: environmentOf(context, itemIndex),
		args: detailsOf(context, itemIndex),
		takesLowered: options.acceptLoweredValues === true,
	};
	return {
		itemIndex,
		call: caller(context, await context.getCredentials('enforraApi', itemIndex)),
		question,
		minutes: Math.min(MOST_MINUTES, Math.max(0, minutes)),
	};
}
