# What it remembers

An agent has five kinds of memory, for different purposes.

| | Holds | Lasts |
|---|---|---|
| **Conversation** | Everything said and done in it | Until you delete it, or as long as `retention` says |
| **Notes** | What matters in one conversation only: "answer in French here" | As long as the conversation |
| **Facts** | Short things about a person: "allergic to peanuts" | Until forgotten |
| **Summaries** | What longer conversations were about | Like facts |
| **Knowledge bases** | Your documents | As long as the files exist |

## Facts and summaries

The agent saves a fact when you ask it to, or when it finds one worth keeping. When a long conversation is shortened, its
summary is kept as well and searched for lasting facts.

With every message, OneAgento looks up what fits and gives it to the model. While there are only a few facts about someone, all of
them go along. No search would see that a question about snacks has to do with an allergy.

You can ask "What do you remember about me?" and "Forget the …".

To confirm every fact yourself before it is saved:

```yaml [agento.yaml]
memory: { facts: { ask_first: true } }
```

Facts are then no longer taken from summaries, since nobody could be asked.

## Notes

A note belongs to one conversation. It goes along with every message there, also after the older part was shortened, and is
deleted with the conversation. No other conversation sees it. The agent chooses between a note and a fact each time it saves
something; "only for this conversation" or "for good" decides it.

## Errands are not memory

"Send me a message when the build is done" is over once it is done, so it does not belong in memory. The agent attaches it
to the running command and gets it back when the command ends. For a time, such as "tomorrow at 9", it uses a
[schedule](../how-to/automation.md). A fact or note that names a running command is not saved.

Commands in the background end when the agent is stopped, and what was attached to them goes too.

## Whose memory it is

Memory belongs to a person, not to the agent. Two people who talk to the same agent do not see each other's facts. A role
decides how much is allowed:

- `private`: reads and writes the person's own memory.
- `read_only`: reads, never writes. This is the visitor's role on a public chatbot.
- `none`: no memory at all.

When the agent works on [outside text](security.md#outside-text), it neither reads nor writes memory. Otherwise a web page
could plant a "fact" about you, or ask for the ones it has.

## Words and meaning

Without further setup, search is by words. With an [embedding model](../how-to/models.md), it is also by meaning: "time off"
finds "holidays". Both results are combined, because each finds things the other misses: meaning is weak on names and
numbers, words are weak on everything said differently.

## Documents are not memory

Facts are few, short and about a person. Documents are many, long and the same for everyone. That is why they are apart:
the agent searches [knowledge bases](../how-to/knowledge.md) when a question needs them, and cites the passage, so that you
can check it.
