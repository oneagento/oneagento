# Back up and upgrade

## Back up

```bash
agento backup /backups/agento-2026-12-25
```

It works while the agent runs. The folder is a complete instance: settings, database, files, keys and secrets. Guard it like
the original. Try it out:

```bash
agento doctor --home /backups/agento-2026-12-25
```

With Postgres, the database is not in the copy. Use `pg_dump` as well.

## Restore

Stop the agent, move the broken instance folder away, copy the backup to its place, and start again.

```bash
mv ~/pip/.agento ~/pip/broken
cp -R /backups/agento-2026-12-25 ~/pip/.agento
agento doctor --home ~/pip/.agento
```

Never run the backup and the original at the same time. They have the same identity and the same bots.

## Upgrade

1. Make a backup.
2. Stop the agent.
3. Get the new version: `git pull && npm install` in the repository, or a new Docker image.
4. Start it. The database is brought up to date by itself.
5. Run `agento doctor`. It names settings that are no longer known.

The database cannot be changed back. To return to the old version, restore the backup.

## Delete what is no longer needed

```yaml [agento.yaml]
retention: { conversation_days: 90 }
media: { retention_days: 30 }
```

Conversations that nobody used for that long are erased, with their files and logs. To erase everything about yourself:

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$API/api/v2/me/data?confirm=yes"
```
