# Talk on Telegram or Discord

The bot answers as **you**: it has your tools and your memory. So it only listens to the chats or people you list, and
refuses to start if you allow everyone.

## Telegram

The short way is `agento setup`: it asks for the token of your bot, shows a code, and lets in the chat that sends this code.
By hand:

1. Create a bot with [@BotFather](https://t.me/BotFather) and store its token:
   ```bash
   agento secrets set TELEGRAM_BOT_TOKEN
   ```
2. Send the bot a message, then find your chat's id. The token is part of the address, so do not share this line:
   ```bash
   curl -s "https://api.telegram.org/bot<token>/getUpdates"
   ```
   It is the number in `"chat":{"id":…}`.
3. Allow that chat:
   ```yaml [agento.yaml]
   channels:
     telegram:
       enabled: true
       allowed_chat_ids: [123456789]
   ```
4. Start the agent with `agento run` and write to the bot.

Only one program can read a bot's messages. If nothing arrives, stop the others.

## Discord

1. In the [developer portal](https://discord.com/developers/applications), create an application, open **Bot**, switch on
   **Message Content Intent**, and copy the token:
   ```bash
   agento secrets set DISCORD_BOT_TOKEN
   ```
2. Under **OAuth2**, make an invite link with the scope `bot` and the permissions *Send Messages*, *Read Message
   History* and *Attach Files*. Open it to invite the bot to your server.
3. Turn on Developer Mode in Discord's settings, right-click your name and copy your user id. Allow it:
   ```yaml [agento.yaml]
   channels:
     discord:
       enabled: true
       owner_ids: ["123456789012345678"]
   ```
4. Start the agent with `agento run` and write to the bot.

## In the chat

| Write | To |
|---|---|
| `/new` | Start a new conversation |
| `/stop` | Stop the answer that is being written, or a step that waits for your permission |
| `/continue <id>` | Go on from an alert |
| `/approve`, `/deny` | Answer a request without the buttons |
| `/help` | See all commands |

You can send files, and the agent can send files back after you approve it.

## If the bot does not start

`agento doctor` says why, for example that the token is missing or that Discord refused the intent. To run the agent for
once without a bot, use `agento run --no-telegram` or `agento run --no-discord`.

## On a server

Telegram can call your server, instead of the agent asking Telegram all the time:

```yaml [agento.yaml]
server:
  public: { enabled: true, port: 14015 }    # your HTTPS address leads here
channels:
  telegram:
    enabled: true
    allowed_chat_ids: [123456789]
    mode: webhook
    webhook_url: https://bot.example.com
```
