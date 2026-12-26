# Releasing OneAgento

For the maintainer. A release starts from a tag; [the workflow](../.github/workflows/release.yml) does the rest
([ADR 0036](architecture/adr/0036-release-from-a-tag.md)). It is off until the list below is done.

## Once, before the first release

- [ ] The npm organisation `oneagento` exists. It holds the scope `@oneagento` for the other packages.
- [ ] The repository is public. npm gives provenance only to public repositories.
- [ ] Private vulnerability reporting is on (Settings → Security). `SECURITY.md` sends people there.
- [ ] The environment `release` exists (Settings → Environments), with you as required reviewer, for tags `v*` only.
- [ ] npm token: a granular access token that may publish to the scope and works without a second factor, valid for a few
      days. Store it as the secret `NPM_TOKEN` **of the environment** `release`, not of the repository.
- [ ] Repository variables: `RELEASE_NAME` = `oneagento`, `RELEASE_SCOPE` = `@oneagento`, and last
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
5. Try it as a stranger would: `npm install -g <name>`, and `docker run` with the new image.

Start with a trial version, `v1.0.0-rc.1`. It goes to the npm tag `next` and never becomes `latest`. Its text may
still be under *Unreleased*.

## After the first release

- [ ] Let npm trust the workflow, so no token is needed. For each package, signed in with your second factor (npm 11.15 or
      newer):

      npm trust github <package> --file release.yml --repo <owner>/<name> --env release --allow-publish --yes

- [ ] Delete the secret `NPM_TOKEN`, and the token on npm.
- [ ] Packages on GitHub: make the image `agento` public.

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
