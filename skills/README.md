# Skills for coding assistants

A skill teaches an assistant such as Claude Code how to do one kind of work. These are for people who use OneAgento.
(Skills that your OneAgento agent itself uses belong in the `skills/` folder of its instance.)

| Skill | What it does |
|---|---|
| [oneagento-config](oneagento-config/SKILL.md) | Sets up, changes and repairs the configuration of a OneAgento agent, with [ten ready-made agents](oneagento-config/references/agents.md) to start from |

## Install

For all your projects in Claude Code:

```bash
git clone --depth 1 https://github.com/oneagento/oneagento.git
mkdir -p ~/.claude/skills
cp -r oneagento/skills/oneagento-config ~/.claude/skills/
```

For one project, copy it to `.claude/skills/` in that project instead. Then ask in your own words, for example "make me a
OneAgento agent that watches my website" or "connect my agent to Telegram".

The skill leaves the values of your keys to you: it gives you the command, and you type the key in your own terminal. It
asks before it lets your agent do more, or lets others reach it.

## Without an assistant

The ten agents also work on their own. Copy one file over the `agento.yaml` of a **new** instance, and follow the comment at
its top.

`packages/cli/test/skills.test.ts` checks every agent and every recipe against the current version.
