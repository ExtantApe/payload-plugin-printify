# Releasing

One description everywhere: `package.json` (`description`, `keywords`) is the source; GitHub's description and topics are synced from it before each release, npm takes it at release, and the Release workflow refuses to publish if GitHub differs.

One process for every EXTANT APE package:

1. Bump `version` in `package.json` (and the changelog, if any), commit as `Release x.y.z`, tag `vx.y.z`, and push the commit and the tag.
2. The Release workflow has two jobs. The build job checks that the tagged commit is on `main`, then tests, builds and packs the version. The publish job publishes the packed file straight to npm with provenance, through trusted publishing (OIDC, no stored token). No approval step follows, so tag only a release that is ready to be public.
3. Confirm it with `npm view @extantape/payload-plugin-printify@x.y.z version`. It should print `x.y.z`.

Every release note opens with a line saying whether it is a security release and what a host must do.

Running the workflow again for a version that is already on npm fails at the publish step, because npm never overwrites a version.

Pushing the `vX.Y.Z` tag publishes, so a session pushes it only after checks and the security review pass. Push the release commit to `main` before the tag. Sessions never run `npm publish` by hand and never handle npm sign-in or tokens.

The owner publishes a new package's first version by hand (`npm publish --access public`), because npm can only trust a workflow for a package that exists. Then the owner runs once:

```bash
npm trust github <package-name> --repo ExtantApe/<repo> --file release.yml --environment npm-publish --allow-publish --yes
```

A new package's trusted publisher is set with this command. It allows direct publishing and names the `npm-publish` environment. A package that is already set up keeps its current trusted publisher until the owner replaces it. npm can't edit a trusted publisher, so replacing one means revoking the old one first, then running this command.
