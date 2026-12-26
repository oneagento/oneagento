# What it remembers

An agent has four kinds of memory, for different purposes.

| | Holds | Lasts |
|---|---|---|
| **Conversation** | Everything said and done in it | Until you delete it, or as long as `retention` says |
| **Facts** | Short things about a person: "allergic to peanuts" | Until forgotten |
| **Summaries** | What longer conversations were about | Like facts |
| **Knowledge bases** | Your documents | As long as the files exist |

## Facts and summaries

The agent saves a fact when you ask it to, or when it finds one worth keeping. When a long conversation is shortened, its
summary is kept as well and searched for lasting facts.

With every message, OneAgento looks up what fits and gives it to the model. While there are only a few facts about someone, all of
them go along. No search would see that a question about snacks has to do with an allergy.

You can ask "What do you remember about me?" and "Forget the …".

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
