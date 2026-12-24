# Changelog

## [1.2.1] - 2026-12-24
- iOS 15.0 is now the minimum iOS version (was 17.5). The bundled iOS framework is the same native iOS SDK `6.0.3` source, rebuilt for iOS 15.0. Its public API and exported symbols are unchanged.
- The example app targets iOS 15.0.

## [1.2.0] - 2026-12-18
- Add `HawcxProfileClient` to read and edit the signed-in user's own Hawcx Profile from apps that act as a public OAuth client: token exchange for a `profile:self` token, in-memory cache capped at the access token's expiry, `X-Config-Id` on every request, typed `HawcxProfileError`. Needs an OP with the public-client token exchange and the per-client opt-in turned on.
- Add the signed-in user's own consents and audit trail to `HawcxProfileClient`: `getMyConsents`, `setMyConsent` and `getMyAudit`, with cursor paging.
- Add `HawcxTokenClient.exchangeCode` so apps without a backend can redeem the V6 sign-in's authorization code and PKCE verifier at `/oauth2/token` as a public OAuth client (no secret): returns the ID token, its claims (checked for `aud`/`azp`, `sub`, optional `iss` and `nonce`), the access token and, when issued, a refresh token; typed `HawcxTokenError`.
- Add `HawcxTokenClient.refresh` (refresh-token grant with rotation; overlapping refreshes of the same token share one request, and one with another scope is refused without sending) and `HawcxTokenClient.revoke` (RFC 7009) for public clients, with the backend SDKs' error codes mapped onto `HawcxTokenError`.
- `HawcxProfileClient` and `HawcxTokenClient` refuse an answer that was redirected away from the requested endpoint (React Native's `fetch` follows redirects). Base URLs the native stack would rewrite (a non-ASCII host, `..` in the path, unescaped characters such as `|`) are refused with `invalid_input`.
- README, examples and doc comments use `https://api.hawcx.com` as the example host (the earlier example hosts no longer exist), and the example app no longer ships a Config ID. `package.json` `repository` now names this repo (hawcx/reactnative_sdk), so the npm page links to it.

## [1.1.5] - 2026-04-24
- Fix iOS React Native bridge exports for backend token persistence, post-auth session notification, and push helper APIs.
- Add iOS bridge parity coverage so JavaScript methods, Objective-C exports, and Swift implementations stay aligned.
- Remove the runtime `Buffer` dependency from APNs token encoding for React Native app compatibility.

## [1.1.4] - 2026-04-24
- Fix V6 React Native flows that could remain on the identifier step when prompt or completion events do not include a trace ID.
- Allow successful V6 completions without requiring `traceId` in event normalization or React state handling.
- Update the example app to handle backend-selected primary method prompts more reliably while keeping MFA method selection explicit.


## [1.1.1] - 2026-04-12
- Refresh the bundled iOS Hawcx framework to native iOS SDK `6.0.3`.
- Fix iOS consumer builds by shipping compiled Swift module binaries in the vendored XCFramework.

## [1.1.0] - 2026-04-12
- Add the public V6 adaptive authentication flow for React Native.
- Ship V6-ready example apps, docs, and README guidance across iOS and Android.
- Publish `HawcxReactNative` to CocoaPods in addition to the npm package release.

## [1.0.8] - 2026-01-21
- Android biometrics restriction issue fixed

## [1.0.4] - 2025-11-28
- Include Android sources in npm package and clarify linking error message.

## [1.0.3] - 2025-11-19
- TODO: add release notes

## [1.0.2] - 2025-11-18
- OAuth flow update
- Android release prep

## [1.0.1] - 2025-11-17
- Point native Android/iOS SDKs at new production authentication endpoint
- Refresh bundled Hawcx Android/iOS binaries for the 1.0.1 cut
- Harden linting by guarding React imports when running CocoaPods validation

## [0.0.1] - 2025-11-15
- Initial React Native bridge for Hawcx V5 authentication
- Added HawcxClient helpers, hooks, push support, and example app
