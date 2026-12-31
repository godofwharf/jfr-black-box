# Releasing Black Box

GitHub Releases distributes Standard and Full CLI archives for macOS and Linux
(x86-64 and ARM64), a platform-independent viewer archive, the Rust source package
(`jfr-black-box-<version>.crate`), the standalone parser (`jfr_black_box.wasm`),
and `SHA256SUMS`. The workflow uses GitHub's built-in token. No registry
account or additional secrets are required.

1. Merge the intended version in `Cargo.toml` and `Cargo.lock` into `develop`.
   Inspect `release-files` (viewer, crate, parser and checksums) and the four
   `cli-*` artifacts (each contains both variants) from the PR build.
2. Tag the reviewed commit. For example, for version `0.1.0`:

   ```sh
   git fetch origin develop
   git tag -a v0.1.0 origin/develop -m 'Release 0.1.0'
   git push origin refs/tags/v0.1.0
   ```

3. The workflow checks that the tag matches the crate version and the commit
   is on `develop`, then runs the build and tests again. Review the commit and
   approve the `github-releases` deployment in Actions. The release job verifies
   the source package, viewer and Wasm checksums and adds the eight native archive
   checksums before uploading all assets.
4. Download all release assets into the same directory and verify them with
   `shasum -a 256 -c SHA256SUMS`.

To install the CLI from the downloaded source package, for example:

```sh
tar -xzf jfr-black-box-0.1.0.crate
cargo install --locked --path jfr-black-box-0.1.0
```
