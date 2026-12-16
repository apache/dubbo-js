# Releasing Dubbo JS

Use Node 22 and pnpm 8.15.9. The [release workflow](.github/workflows/release.yml)
uses the public npm registry even when the workspace has a mirror configured.
The package set under `@apachedubbo/` is:

- `dubbo-observable`, `dubbo`, `dubbo-node`, `dubbo-web`
- `dubbo-express`, `dubbo-fastify`, `dubbo-next`
- `protoc-gen-apache-dubbo-es`, `protoc-gen-apache-dubbo-web`

Private test and benchmark workspaces, examples and documentation stay out of
npm. To change the release version, use `make setversion SET_VERSION=X.Y.Z`
and review the manifests, internal references and lockfile together. Commit
them before creating the `dubbo3-X.Y.Z` tag. Prereleases use the npm `next`
tag and stable releases use `latest`.

For a local rehearsal from the repository root, use a fresh output directory
(move an existing `dist/release` aside). The installation test needs JDK 21,
Maven and protoc.

```sh
export npm_config_registry=https://registry.npmjs.org
pnpm install --frozen-lockfile --ignore-scripts
make release
DUBBO_RELEASE_DIR="$PWD/dist/release" npm run test:package --workspace=@apachedubbo/dubbo-node-test
node scripts/release.mjs check
```

The last command checks registry contents without writing. A tag build fails
if any version exists with different bytes. Retries skip identical tarballs.

Protect the GitHub environment `npm` with required reviewers and a tag
allowlist. Set its variable `RELEASE_ENABLED=true` when configured. A package
owner must bind [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
for each package to `apache/dubbo-js`, workflow `release.yml`, environment
`npm`. Allow direct publishing. Configure a new publisher close to the actual
upload, after the vote. npm requires a successful first publish within two
days. A skipped package does not validate its binding.

No npm token is used in Actions. For a new package without a publisher,
the scope owner can bootstrap it **after approval** by running
`npm publish <voted.tgz> --ignore-scripts --registry=https://registry.npmjs.org --access=public --tag=next`
from outside the workspace with their own authenticated npm CLI. Use
`--tag=latest` for a stable version. Let the workflow verify the already
published tarball. Register its publisher just before the next version.

## Vote and promote

Only release candidates built from a reviewed tag in this repository can be
promoted. A branch run is a rehearsal. Follow the [Dubbo release
guide](https://dubbo.apache.org/en/contact/committer/release-guide/common/).
The release manager downloads the candidate artifact, verifies the hashes,
signs the source archive locally with a key listed in the Dubbo KEYS file,
and puts the signed source, its SHA-512 sidecar, the tag and the commit up
for the PMC vote. Retain the candidate run ID and the SHA-512 of
`SHA512SUMS` from the run summary in the vote record.

After approval, promote the signed source on ASF distribution. Run this
workflow manually **on the same tag** within the artifact retention period
(30 days or the repository limit). Enter the original `candidate_run`,
`manifest_sha512` and `vote_url` (the result thread on lists.apache.org).
The approver must read the result and match the tag, commit and digest.
The workflow checks the URL format and the candidate bytes. It cannot
determine the vote outcome. If the artifact expires, prepare a new candidate
and repeat review. Never substitute a fresh build for voted artifacts.
