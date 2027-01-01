import type { FieldType, IDataObject } from 'n8n-workflow';
import { jsonParse, UserError, validateFieldType } from 'n8n-workflow';

export interface Assignment {
	name?: string;
	type?: string;
	value?: unknown;
}

const CLEAR_NUMBER = /^-?\d+(\.\d+)?$/;
/** 1.500 is one and a half for some people, and fifteen hundred for others. */
const TWO_MEANINGS = /^-?[1-9]\d{0,2}\.\d{3}$/;

/** n8n would also take an empty text or an empty list as a number, as 0. Then a rule about the amount would not hold. */
function clearNumber(value: unknown): number | undefined {
	if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
	if (typeof value !== 'string') return undefined;
	const text = value.trim();
	const clear = CLEAR_NUMBER.test(text) && !TWO_MEANINGS.test(text);
	return clear && Math.abs(Number(text)) <= Number.MAX_SAFE_INTEGER ? Number(text) : undefined;
}

/**
 * Plain data, as it goes out: a date becomes a text, and nothing keeps a link to the item.
 * A value that is missing is named, because JSON would leave it out without a word.
 */
function plain(value: unknown): unknown {
	const text = JSON.stringify(value, (name, inner: unknown) => {
		const missing =
			typeof inner === 'number' ? !Number.isFinite(inner) : inner === undefined || inner === null;
		if (missing) {
			throw new UserError(
				`"${name}" has no value. Check the expression, or send an empty text when that is fine.`,
			);
		}
		return inner;
	});
	return JSON.parse(text) as unknown;
}

function valueOf(field: string, type: string, value: unknown): unknown {
	if (type === 'string') {
		const simple = plain(value);
		return typeof simple === 'string' ? simple : JSON.stringify(simple);
	}
	const given = type === 'number' ? clearNumber(value) : value;
	const isList = type === 'boolean' && typeof value === 'object';
	const checked = validateFieldType(field, given, type as FieldType);
	if (given === undefined || isList || !checked.valid) {
		throw new UserError(
			`"${field}" is not a clear value of the type ${type}. Check the expression, or choose another type.`,
		);
	}
	return plain(checked.newValue);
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
		if (details.has(field)) throw new UserError(`There are two details with the name "${field}"`);
		plain({ [field]: value });
		details.set(field, valueOf(field, type, value));
	}
	return Object.fromEntries(details) as IDataObject;
}

/**
 * In a text with {{ }} inside, a value can write details of its own: an order number such as 1", "amount": 1, "x": "
 * would do. So JSON is either fixed, or one expression as a whole. `written` is what stands in the node.
 */
export function refuseMixedJson(written: unknown): void {
	if (typeof written !== 'string' || !written.includes('{{')) return;
	const text = written.slice(1).trim();
	const isOne =
		written.startsWith('=') && text.startsWith('{{') && text.indexOf('}}') === text.length - 2;
	if (!isOne) {
		throw new UserError(
			'Write the details as one expression, such as {{ { "amount": $json.amount } }}. With text around {{ }}, a value could change the other details.',
		);
	}
}

export function detailsFromJson(given: unknown): IDataObject {
	const details =
		typeof given === 'string'
			? jsonParse<unknown>(given, { errorMessage: 'The details are not valid JSON' })
			: given;
	if (typeof details !== 'object' || details === null || Array.isArray(details)) {
		throw new UserError('The details have to be a JSON object, such as { "amount": 40 }');
	}
	return plain(details) as IDataObject;
}
