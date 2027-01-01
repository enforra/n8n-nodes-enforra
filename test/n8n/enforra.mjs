// Plays Enforra for a test. It answers like the real server, with three fixed rules:
// a refund up to 100 runs, a larger one needs a person, deleting is never allowed. An export returns at most 100 rows.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const KEY = 'enf_cloud_test_0000';
/** The key of another client. */
export const OTHER_KEY = 'enf_cloud_other_0000';

/** The person who is asked: an order that begins with "yes" is approved, one with "no" is declined, all others wait. */
function person(order) {
	if (order.startsWith('yes')) return 'approved';
	return order.startsWith('no') ? 'rejected' : 'pending';
}

export function startEnforra(port) {
	const events = new Map();
	const asked = [];
	/** What the person says about an order that does not say so itself. */
	const answers = new Map();

	function decide({ tool_name: tool, args_summary: args }, lowers) {
		const id = randomUUID();
		const event = {
			id,
			digest: createHash('sha256').update(id).digest('hex'),
			state: answers.get(args.order) ?? person(String(args.order ?? '')),
			claimed: false,
		};
		events.set(id, event);
		const answer = (decision, more = {}) => ({
			decision,
			should_execute: decision === 'allow',
			reason: `The test says ${decision}.`,
			runtime_event_id: id,
			enforcement_mode: 'enforce',
			...more,
		});
		if (tool === 'refund_order' && args.amount <= 100) return answer('allow');
		if (tool === 'refund_order')
			return answer('require_approval', {
				approval_binding_digest: event.digest,
				effective_args: args,
			});
		if (tool === 'export_rows' && lowers)
			return answer('allow', { effective_args: { ...args, rows: Math.min(args.rows, 100) } });
		return answer('block');
	}

	const server = createServer(async (request, response) => {
		const send = (status, body) => {
			response.writeHead(status, { 'content-type': 'application/json' });
			response.end(JSON.stringify(status < 400 ? body : { status, detail: body }));
		};
		let text = '';
		for await (const part of request) text += part;
		const body = JSON.parse(text || '{}');
		const [, , , id, step] = request.url.split('/');
		const key = request.headers.authorization?.replace('Bearer ', '');
		if (![KEY, OTHER_KEY].includes(key)) return send(401, 'Unauthorized');
		if (id === undefined) {
			asked.push({ key, ...body });
			return send(201, decide(body, request.headers['x-enforra-constraint-version'] === '1'));
		}
		const event = events.get(id);
		if (event === undefined) return send(404, 'Runtime event not found.');
		if (step === 'status')
			return send(200, {
				approval_status: event.state,
				approved: event.state === 'approved',
				approval_binding_digest: event.digest,
			});
		if (
			event.state !== 'approved' ||
			event.claimed ||
			body.approval_binding_digest !== event.digest
		)
			return send(409, 'This approval cannot be used.');
		event.claimed = true;
		return send(200, { claimed: true });
	});
	server.listen(port);
	return {
		server,
		answers,
		asked,
		used: () => [...events.values()].filter(({ claimed }) => claimed).length,
	};
}
