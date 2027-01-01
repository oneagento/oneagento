# How to

Each guide solves one task and assumes you have an agent that answers. If not, start with
[your first agent](../tutorial/first-agent.md).

**Shape the agent**
- [Choose models](models.md)
- [Decide what the agent may do](permissions.md)
- [Add tools with MCP](mcp.md)
- [Answer from your documents](knowledge.md)
- [Test your agent](evals.md)
- [Write a plugin](plugins.md)

**Reach it**
- [Use the web app](web-app.md)
- [Put a chatbot on a website](public-chatbot.md)
- [Let people sign in with their own account](sign-in.md)
- [Talk on Telegram or Discord](chat-channels.md)
- [Write a client](clients.md)
- [Connect agents to each other](other-agents.md)
- [Prove to other systems that it is your agent](prove-identity.md)
- [Let your own system see the messages](message-hooks.md)
- [Let it work by itself](automation.md)

**Run it**
- [Run it on a server](server.md)
- [Run it behind an API gateway](api-gateway.md)
- [Back up and upgrade](backup.md)
- [Move from the Python version](from-python.md)

## Used in every guide

**Settings** go into `agento.yaml` in the instance folder. Every one is listed in the
[settings reference](../reference/settings.md), with when a change takes effect. `agento validate` checks the file and
names the line of a mistake.

**Secrets** never go into `agento.yaml`. Store them with `agento secrets set NAME`, which asks for the value without
showing it, and write `${secret:NAME}`. Never paste a key into a chat with an agent. If it happens, OneAgento removes keys of
known formats before the message is stored or sent to a model (`engine.mask_pasted_keys`); passwords it cannot recognise.

**Calls to the API** use these two shortcuts, set in the instance folder's parent:

```bash
API=http://127.0.0.1:14014
TOKEN=$(cat .agento/state/admin-token)
```
