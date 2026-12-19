# Releasing

`.github/workflows/release-npm.yml` publishes `@hawcx/react-native-sdk` to npm when a `v*` tag is pushed on a commit that is on `main`.

## Steps

1. In a pull request to `main`, set the new version in three places:
   - `package.json` `version` (the podspec reads its version from here)
   - `android/build.gradle`, the default after `HAWCX_REACT_NATIVE_ANDROID_VERSION`
   - `CHANGELOG.md`, a `## [x.y.z] - YYYY-MM-DD` section
2. Merge it. CI (`ci.yml`) must be green.
3. Tag the merged commit and push the tag:

   ```sh
   git fetch origin
   git tag vX.Y.Z origin/main
   git push origin vX.Y.Z
   ```

4. The workflow runs lint, typecheck, tests and the build, then waits for a reviewer to approve the `npm-production` deployment. Approve it in the run.
5. The publish job:
   - checks the tag is on `main`;
   - checks the three versions match the tag;
   - publishes with provenance;
   - checks that npm serves the new version;
   - creates a GitHub Release with notes generated from the merged pull requests.

Prerelease versions (`x.y.z-rc.1`) are refused. Every publish becomes npm's `latest`, so release only from the newest line on `main`.

A manual run (Actions → release-npm → Run workflow, on the tag) publishes but doesn't create the GitHub Release; create it with `gh release create vX.Y.Z --verify-tag --generate-notes` if you need one.

1.2.0 was published by hand, before this workflow existed. The first version the workflow publishes is the next one.

If a run fails before the publish step (for example a version mismatch), delete the tag (`git push origin :refs/tags/vX.Y.Z`), fix `main` and tag again. Once a version is on npm, never move its tag. Re-running a publish for a version that is already on npm does nothing.

## CocoaPods

React Native apps install the iOS pod from the npm package (autolinking), so they don't need CocoaPods trunk. To keep the trunk entry current, a pod owner runs this from the release tag, because the podspec fetches its source by the tag `v<version>`:

```sh
pod trunk push HawcxReactNative.podspec
```

## One-time setup

Do both before pushing the first tag, and create the GitHub environment first. GitHub creates `npm-production` with no reviewers the first time a workflow job uses it. If npm already trusts the workflow at that point, anyone who can push a `v*` tag could publish without approval.

- **GitHub** (a repository admin): Settings → Environments → New environment `npm-production`.
  - Add required reviewers.
  - Under deployment branches and tags, choose "Selected branches and tags" and add the tag rule `v*`.
- **npm** (a maintainer of `@hawcx/react-native-sdk`): npmjs.com → the package → Settings → Trusted Publisher → GitHub Actions.
  - Organization or user: `hawcx`
  - Repository: `reactnative_sdk`
  - Workflow filename: `release-npm.yml`
  - Environment name: `npm-production`

  After the first publish from the workflow, you can set publishing access to require two-factor authentication and disallow tokens, so only the workflow can publish.
