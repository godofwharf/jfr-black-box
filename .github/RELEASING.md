# Releasing Black Box

The library and CLI ship together as `jfr-black-box` on crates.io. The GitHub
release contains the standalone parser (`jfr_black_box.wasm`) and its SHA-256
checksum. The parser runs inside a host such as `web/parser.js`.

## First publication

1. Create a short-lived [crates.io API token](https://crates.io/settings/tokens)
   with permission to publish a new crate. Store it as `CRATES_IO_BOOTSTRAP_TOKEN`
   in the GitHub **crates-io environment**. Keep this environment restricted to
   `v*` tags with a required reviewer.
2. Follow the release steps below. After the first successful crates.io upload,
   revoke the token and delete the environment secret.
3. In the crate's settings, configure [trusted publishing](https://crates.io/docs/trusted-publishing)
   for `godofwharf/jfr-black-box`, workflow `release.yml`, environment `crates-io`.
   Subsequent runs request a temporary token through GitHub OIDC.

## Release a stable version

1. Merge the intended `Cargo.toml` version and matching `Cargo.lock` into
   `develop`. Check the PR build and inspect the `rust-package` and `jfr-wasm`
   workflow artifacts. Each crates.io version can be published only once.
2. Tag the reviewed commit. For example, for version `0.1.0`:

   ```sh
   git fetch origin develop
   git tag -a v0.1.0 origin/develop -m 'Release 0.1.0'
   git push origin refs/tags/v0.1.0
   ```

3. In Actions, check the tag and commit before approving the `crates-io` job.
   The workflow checks the version and ancestry, repeats the PR build, publishes
   the crate, then attaches the tested Wasm binary and checksum to the release.
4. Download both files into the same directory and run
   `shasum -a 256 -c jfr_black_box.wasm.sha256`.

If only the GitHub release job fails, rerun the failed job in the original run
to reuse the tested artifact. Check for a partially created release before
retrying. Do not republish a version already present on crates.io.
