# Releasing OneAgento

For the maintainer. A release starts from a tag; [the workflow](../.github/workflows/release.yml) does the rest
([ADR 0036](architecture/adr/0036-release-from-a-tag.md)). It is off until the list below is done.

## Once, before the first release

- [x] The npm organisation `oneagento` exists. It holds the scope `@oneagento` for the other packages.
- [x] The repository is public. npm gives provenance only to public repositories.
- [x] Private vulnerability reporting is on (Settings → Security). `SECURITY.md` sends people there.
- [x] The environment `release` exists (Settings → Environments), with you as required reviewer, for tags `v*` only.
- [x] npm token: a granular access token that may publish to the scope and works without a second factor, valid for a few
      days. Store it as the secret `NPM_TOKEN` **of the environment** `release`, not of the repository.
- [x] Repository variables: `RELEASE_NAME` = `oneagento`, `RELEASE_SCOPE` = `@oneagento`, and last
      `RELEASE_ENABLED` = `true`.

## Every release

1. In `CHANGELOG.md`, move the text under *Unreleased* to `## 1.0.0 (<date>)`. It becomes the text of the release page.
2. Merge it to `main` and wait until CI is green.
3. Tag it:

   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```

4. Approve the images, then npm. **npm cannot be undone:** a version number is used up for good.
5. Wait about 10 minutes: npm looks at new packages first, and nobody can install before the last one is through. Then try
   it as a stranger would: `npm install -g <name>`, and `docker run` with the new image.

Start with a trial version, `v1.0.0-rc.1`. It goes to the npm tag `next` and never becomes `latest`. Its text may
still be under *Unreleased*.

## After the first release

- [ ] Let npm trust the workflow, so no token is needed. **Do it just before the next release:** npm forgets the setting when
      no release has used it within 2 days. `npm login`, then `npm run release:trust` (npm 11.15 or newer). npm asks for your
      second factor once; choose to skip it for the next 5 minutes.
- [ ] When that release is out, delete the secret `NPM_TOKEN`, and the token on npm.
- [x] Packages on GitHub: the image `agento` is public.

## When something goes wrong

| What | Do |
|---|---|
| It stops before npm | Nobody can install anything yet. Fix it, delete the tag, tag again |
| It stops in the middle of npm | *Re-run failed jobs*. What is there already is skipped |
| "is there already with other content" | That version is used up. Release the next one |
| A bad release is out | `npm deprecate <package>@<version> "<reason>"`, then release a fixed version |

## Try the parts without publishing

```bash
npm run release:build -- --version 1.0.0-rc.0
npm run release:smoke
node tools/release/plan.mjs v1.0.0 --repository <owner>/<name> --name <name> --scope <scope>
```
