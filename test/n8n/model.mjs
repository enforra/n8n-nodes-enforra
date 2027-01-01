// Plays the language model of an agent, in the form of OpenAI: it looks up the order, asks for the refund, and says what came out.
import { createServer } from 'node:http';

const textOf = (content) =>
	Array.isArray(content) ? content.map(({ text }) => text ?? '').join(' ') : String(content ?? '');

export function startModel(port) {
	const server = createServer(async (request, response) => {
		let text = '';
		for await (const part of request) text += part;
		const { messages = [], model, stream } = JSON.parse(text || '{}');
		const asked = messages.findLastIndex(({ role }) => role === 'user');
		const order = textOf(messages[asked]?.content).match(/\d+/)?.[0] ?? '';
		const [found, refunded] = messages
			.slice(asked + 1)
			.filter(({ role }) => role === 'tool')
			.map(({ content }) => textOf(content));
		const call = (name, args) => ({
			role: 'assistant',
			content: null,
			tool_calls: [
				{
					id: `call_${messages.length}`,
					index: 0,
					type: 'function',
					function: { name, arguments: JSON.stringify(args) },
				},
			],
		});
		const paid = Number(found?.match(/paid\W+(\d+)/)?.[1]);
		const message =
			found === undefined
				? call('look_up_order', { input: order })
				: refunded === undefined
					? call('refund_order', { order, amount: paid })
					: { role: 'assistant', content: `The tool said: ${refunded}` };
		const finish = message.tool_calls === undefined ? 'stop' : 'tool_calls';
		const head = { id: 'x', created: 1, model };
		if (stream === true) {
			response.setHeader('content-type', 'text/event-stream');
			for (const choice of [
				{ delta: message, finish_reason: null },
				{ delta: {}, finish_reason: finish },
			]) {
				const part = {
					...head,
					object: 'chat.completion.chunk',
					choices: [{ index: 0, ...choice }],
				};
				response.write(`data: ${JSON.stringify(part)}\n\n`);
			}
			response.end('data: [DONE]\n\n');
			return;
		}
		response.setHeader('content-type', 'application/json');
		response.end(
			JSON.stringify({
				...head,
				object: 'chat.completion',
				choices: [{ index: 0, message, finish_reason: finish }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			}),
		);
	});
	return server.listen(port);
}
