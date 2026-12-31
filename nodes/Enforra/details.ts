import type { FieldType, IDataObject } from 'n8n-workflow';
import { jsonParse, UserError, validateFieldType } from 'n8n-workflow';

export interface Assignment {
	name?: string;
	type?: string;
	value?: unknown;
}

/** Plain data, as it goes out: a date becomes a text, and nothing keeps a link to the item. */
function plain(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value)) as unknown;
}

/**
 * The fields of the node, each in the type that was chosen. An amount has to be a number, or no rule can compare it.
 * Every error here is for the person who fills in the node, and says what to do.
 */
export function detailsFromFields(assignments: Assignment[]): IDataObject {
	if (assignments.length === 0) {
		throw new UserError('Add the details that your rules look at, or choose "No Details"');
	}
	const details = new Map<string, unknown>();
	for (const { name = '', type = 'string', value } of assignments) {
		const field = name.trim();
		if (field === '') throw new UserError('One of the details has no name');
		if (value === undefined || value === null) {
			throw new UserError(
				`"${field}" has no value. Check the expression, or send an empty text when that is fine.`,
			);
		}
		if (type === 'string') {
			details.set(field, typeof value === 'object' ? JSON.stringify(value) : String(value));
			continue;
		}
		const checked = validateFieldType(field, value, type as FieldType);
		if (!checked.valid) {
			throw new UserError(`"${field}" should be of the type ${type}, but it is not`);
		}
		details.set(field, plain(checked.newValue));
	}
	return Object.fromEntries(details) as IDataObject;
}

export function detailsFromJson(given: unknown): IDataObject {
	if (typeof given === 'string' && given.trim() === '') return {};
	const details =
		typeof given === 'string'
			? jsonParse<unknown>(given, { errorMessage: 'The details are not valid JSON' })
			: given;
	if (typeof details !== 'object' || details === null || Array.isArray(details)) {
		throw new UserError('The details have to be a JSON object, such as { "amount": 40 }');
	}
	return plain(details) as IDataObject;
}
