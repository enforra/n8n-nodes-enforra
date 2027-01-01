import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

/** No action has this number. Whoever has a valid key hears "not found", and nothing is recorded. */
const NO_ACTION = '00000000-0000-0000-0000-000000000000';

export class EnforraApi implements ICredentialType {
	name = 'enforraApi';

	displayName = 'Enforra API';

	icon: Icon = {
		light: 'file:../nodes/Enforra/enforra.svg',
		dark: 'file:../nodes/Enforra/enforra.dark.svg',
	};

	documentationUrl = 'https://github.com/enforra/n8n-nodes-enforra#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			placeholder: 'enf_cloud_...',
			description: 'The key of an Enforra project. You make it in Enforra under Admin > API Keys.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.enforra.com',
			required: true,
			description: 'Only change this when Enforra gave you an address of your own',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(new RegExp("/+$"), "")}}',
			url: `/v1/decide/${NO_ACTION}/status`,
			method: 'GET',
			ignoreHttpStatusErrors: true,
		},
		// "Not found" is the right answer here, so everything else that is not a success is named.
		rules: [
			...[401, 403, 429, 500, 502, 503].map((value) => ({
				type: 'responseSuccessBody' as const,
				properties: {
					key: 'status',
					value,
					message:
						value === 401
							? 'Enforra does not know this API key'
							: `Enforra answered with an error (${value}). Try again in a minute.`,
				},
			})),
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'status',
					value: undefined,
					message: 'This does not answer like Enforra. Check the base URL.',
				},
			},
		],
	};
}
