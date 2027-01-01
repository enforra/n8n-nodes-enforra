# Enforra for n8n

Your AI agent refunds $20 on its own, and asks you before it refunds $5,000.

Put this node in front of a step that matters, such as a refund, an email or a deletion. [Enforra](https://enforra.com) looks at your rules first: the step runs, it is stopped, or a person is asked. The rules are in one place, for all your workflows and clients, and not in a prompt.

![A workflow in n8n: an AI agent calls a tool, Enforra checks it, and only the output "Run" leads to the refund](https://raw.githubusercontent.com/enforra/n8n-nodes-enforra/main/docs/workflow.png)

- [Installation](#installation)
- [Credentials](#credentials)
- [Operations](#operations)
- [Usage](#usage)
- [When something goes wrong](#when-something-goes-wrong)
- [What is sent](#what-is-sent)
- [Compatibility](#compatibility)
- [Resources](#resources)

## Installation

In n8n, open **Settings > Community nodes > Install** and enter `@enforra/n8n-nodes-enforra`.

n8n has not verified this node yet. So from version 3 on, whoever runs your n8n has to allow such nodes first, with the environment variable `N8N_UNVERIFIED_PACKAGES_ENABLED=true`.

**You use n8n Cloud, or you cannot install nodes?** The same check also works with the nodes that every n8n has. [This guide](https://enforra.com/docs/n8n) has the workflow to import.

## Credentials

You need an Enforra account. There is a free plan with 10,000 actions a month: [create one](https://enforra.com/create-account).

1. In Enforra, open **Admin > API Keys** and create a key for your project.
2. In n8n, create a credential of the type **Enforra API** and paste the key.

n8n tests the key when you save it. That is not recorded as an action.

## Operations

**Check** asks Enforra about the next step. The node has two outputs:

| Output         | When                                                                 |
| -------------- | -------------------------------------------------------------------- |
| **Run**        | Your rules allow it, or a person has said yes                        |
| **Do Not Run** | Your rules stop it, a person has said no, or nobody answered in time |

Each item keeps its data and gets one more field, `enforra`:

```json
{
  "enforra": {
    "run": false,
    "decision": "require_approval",
    "reason": "A person said no.",
    "args": { "order": "1042", "amount": 5000 },
    "eventId": "…",
    "mode": "enforce"
  }
}
```

## Usage

### In front of any step

1. Add the **Enforra** node before the step. Connect its output **Run** directly to the step, in the same workflow.
2. **Agent** is the name of your agent or workflow in Enforra, such as `support-agent`.
3. **Action** is what the next step does, such as `refund_order`. Always use the same name, because your rules look for it.
4. **Details** are what your rules have to know, such as `amount`. Choose the type **Number** for numbers, or no rule can compare them.
5. In your step, take the values from `enforra.args`, such as `{{ $json.enforra.args.amount }}`. These are the values that were checked.

A new project in Enforra only watches, so nothing is stopped at first. When your rules are ready, switch it to **Enforce**.

With **Using JSON**, write the details as one expression: `{{ { "amount": $json.amount } }}`. A text with several `{{ }}` inside is refused, because a value such as an order number could then change the amount.

### In front of a tool of an AI agent

An agent can only leave out a check that it has to ask for itself. So put the check inside of the tool:

1. Make a workflow of its own for each tool that changes something: **When Executed by Another Workflow**, then **Enforra**, then the action on the output **Run**.
2. Give it to your **AI Agent** as a **Call n8n Workflow Tool**.

The agent waits while a person decides. When the answer is no, it reads the reason and can go on. [examples/refund-tool.json](https://github.com/enforra/n8n-nodes-enforra/blob/main/examples/refund-tool.json) is such a workflow, ready to import.

### When your rules ask a person

People answer in Enforra, also on a phone, or right in Slack. Emails and messages in Microsoft Teams bring them to Enforra.

The node looks about every five seconds, for ten minutes at most. **Options > Wait for a Person** changes that, up to an hour. The workflow keeps running while it waits, so a time limit in its settings has to be longer.

Enforra accepts each yes only once. n8n itself can still run a step again with an old yes: when you retry a failed execution, or press **Execute step**.

### When a rule lowers a value

A rule can say "at most 100 rows" and lower the value in place of stopping the step. The new value is in `enforra.args`. Take it from there in your next step, and then switch on **Options > Accept Lowered Values**. As long as that is off, a step whose value was lowered is stopped, so nobody runs it with the old value by mistake.

## When something goes wrong

Without a decision, the step does not run. That is true when Enforra cannot be reached, when the key is wrong, and when a detail has no value:

- By default, the workflow stops with an error. All items are read before anybody is asked.
- With **Settings > On Error > Continue**, the item leaves through **Do Not Run**, and `enforra.reason` says why.
- With **Continue (using error output)**, it leaves through the output **Error**.

When Enforra is only busy, the node tries again by itself for about a minute. So you do not need **Retry On Fail**, which can ask a person twice.

What can go around a check in n8n:

- **Settings > Always Output Data** has to stay off. With it, n8n starts the next step even when nothing may run, so the node refuses to work.
- A **Merge** node between **Run** and your step can start the step without a yes.
- A workflow of its own that only does the check can hand both outputs back in one list. Put the step into the same workflow, or look at `enforra.run` before it.
- A node that you deactivate lets everything through, and so does pinned data in a test.

## What is sent

The name of the agent, the name of the action, the environment, and the details that you choose. Nothing else of your workflow leaves n8n. Leave out passwords, keys and the text of messages. Enforra records the decision and the approval, but not whether your step worked.

## Compatibility

Every change is tested in a real n8n, with the newest version 3 and with version 2. The node needs no other packages.

## Resources

- [Enforra and n8n](https://enforra.com/docs/n8n)
- [How to write rules](https://enforra.com/docs/policies)
- [n8n community nodes](https://docs.n8n.io/integrations/community-nodes/installation/)

MIT license. Questions and mistakes: [issues](https://github.com/enforra/n8n-nodes-enforra/issues) or hello@enforra.com
