# Hawcx React Native SDK

Official React Native bindings for the Hawcx mobile authentication platform. The package
wraps the production Hawcx iOS and Android SDKs so you can ship the current V6 adaptive
flow in a single cross-platform API while keeping existing V5 utilities available during
migration.

## What This Package Includes

- V6 adaptive authentication via `useHawcxV6Auth`, `startV6Flow`, and `hawcxV6Client`
- Production native iOS and Android SDK integrations under the hood
- Redirect, approval polling, and QR approval helpers for V6 flows
- Existing V5 auth and push/session helpers for apps already in production

## Requirements

- React Native 0.73+
- iOS 15.0+
- Android API 26+
- OAuth client credentials kept on your backend

## Installation

Add the package:

```bash
npm install @hawcx/react-native-sdk@1.2.1
```

### iOS

Install pods after adding the package:

```bash
cd ios
pod install
cd ..
```

The Podspec vendors `HawcxFramework.xcframework` automatically, so no manual iOS
framework setup is required.

### Android

The React Native package depends on the released Hawcx Android SDK, so your Android app
must be able to resolve the Hawcx Maven repository.

Add the repository in `android/settings.gradle`:

```groovy
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven {
            url = uri("https://raw.githubusercontent.com/hawcx/hawcx_android_sdk/main/maven")
            metadataSources {
                mavenPom()
                artifact()
            }
        }
    }
}
```

The hosted Hawcx Maven repository is public. You do not need a GitHub token for the
standard React Native setup.

If your Android project still bundles a local `hawcx-*.aar` or uses `flatDir { dirs("libs") }`,
remove that and let Gradle resolve the native SDK from Maven.

If Gradle has cached an older dependency graph, run:

```bash
cd android
./gradlew clean
cd ..
```

## V6 Quick Start

Initialize the SDK once during app bootstrap:

```tsx
import { initialize } from '@hawcx/react-native-sdk';

await initialize({
  projectApiKey: '<YOUR_CONFIG_ID>',
  baseUrl: 'https://api.hawcx.com', // Base URL from the Admin Console
  autoPollApprovals: true,
});
```

### Initialization Notes

- `projectApiKey` is the Hawcx value provisioned for this integration. In current public
  releases, this is the same value you may receive as your project API key / Config ID.
- `baseUrl` should point to your Hawcx tenant host root. Do not append `/v1`, `/auth`,
  or `/hc_auth` yourself.
- `autoPollApprovals` defaults to `true`, which is the right choice for most apps.
- `relyingParty` is optional. Set it only when your backend expects the
  `X-Relying-Party` header for this integration.
- `oauthConfig` is not required for the recommended V6 flow. Keep OAuth credentials on
  your backend.

## How V6 Works

1. Initialize the package with your Config ID and tenant host.
2. Start a flow, usually `signin`, with the user's identifier.
3. Render the next prompt Hawcx returns.
4. Send the user's input back to the SDK.
5. When the flow completes, send the authorization code to your backend.
6. Let your backend exchange the code and create the app session.

The native SDKs handle protocol requests, PKCE when needed, trusted-device storage,
device-trust processing, and approval polling.

## Build an Auth Screen

The recommended React Native integration shape is a screen or coordinator that:

1. holds the current `HawcxV6AuthState`
2. starts the flow
3. reacts to the current prompt
4. forwards the user's input back to the SDK

```tsx
import { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import {
  useHawcxV6Auth,
  type HawcxV6Method,
} from '@hawcx/react-native-sdk';

export function V6AuthScreen() {
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [totp, setTotp] = useState('');
  const v6 = useHawcxV6Auth(undefined, { flowType: 'signin' });

  const renderPrompt = () => {
    switch (v6.state.status) {
      case 'select_method':
        return v6.state.prompt?.prompt.type === 'select_method'
          ? v6.state.prompt.prompt.methods.map((method: HawcxV6Method) => (
              <Button
                key={method.id}
                title={method.label}
                onPress={() => void v6.selectMethod(method.id)}
              />
            ))
          : null;

      case 'enter_code':
        return (
          <>
            <TextInput value={code} onChangeText={setCode} keyboardType="number-pad" />
            <Button title="Continue" onPress={() => void v6.submitCode(code)} />
          </>
        );

      case 'enter_totp':
        return (
          <>
            <TextInput value={totp} onChangeText={setTotp} />
            <Button title="Continue" onPress={() => void v6.submitTotp(totp)} />
          </>
        );

      case 'await_approval':
        return <Text>Waiting for approval...</Text>;

      case 'redirect':
        return <Text>Continue in the browser to finish this step.</Text>;

      default:
        return null;
    }
  };

  return (
    <View>
      <TextInput value={identifier} onChangeText={setIdentifier} />
      <Button
        title="Continue"
        onPress={() =>
          void v6.start({
            flowType: 'signin',
            identifier: identifier.trim(),
          })
        }
      />
      {renderPrompt()}
    </View>
  );
}
```

### V6 Flow Types

`flowType` supports:

- `signin`
- `signup`
- `account_manage`

Most apps should start with `signin`.

## Redirect Handling

When the current prompt is `redirect`, open the provided URL in the browser and forward
the return URL back into the SDK:

```tsx
import { useEffect } from 'react';
import { Linking } from 'react-native';

useEffect(() => {
  const subscription = Linking.addEventListener('url', ({ url }) => {
    void v6.handleRedirectUrl(url);
  });

  return () => subscription.remove();
}, [v6.handleRedirectUrl]);

const openRedirect = async () => {
  if (v6.state.prompt?.prompt.type !== 'redirect') {
    return;
  }

  await Linking.openURL(v6.state.prompt.prompt.url);
};
```

React Native handles the JavaScript callback side, but you still need to register your
callback scheme natively on iOS and Android so the app receives the return URL.

## Backend Exchange

When the flow completes, the SDK returns:

- `session`
- `authCode`
- `expiresAt`
- `codeVerifier` when PKCE was generated by the SDK
- `traceId` for support and correlation

For most apps, send `authCode` and `codeVerifier` to your backend immediately over HTTPS
and perform the exchange there. Keep OAuth client credentials and token verification on
the server, not in the React Native app.

Recommended payload shape:

```json
{
  "authCode": "<authCode>",
  "codeVerifier": "<optional-codeVerifier>",
  "identifier": "user@example.com",
  "session": "<optional-session>"
}
```

Your backend should:

1. exchange `authCode` and `codeVerifier` with the Hawcx backend SDK
2. verify the returned claims
3. create your app session or tokens
4. return the app auth result your app needs

### React Native app-to-backend example

```tsx
import { useEffect } from 'react';
import {
  storeBackendOAuthTokens,
  useHawcxV6Auth,
} from '@hawcx/react-native-sdk';

useEffect(() => {
  if (v6.state.status !== 'completed' || !v6.state.completed) {
    return;
  }

  const run = async () => {
    const response = await fetch('https://your-backend.example.com/api/hawcx/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authCode: v6.state.completed.authCode,
        codeVerifier: v6.state.completed.codeVerifier,
        identifier,
        session: v6.state.completed.session,
      }),
    });

    if (!response.ok) {
      throw new Error('Backend exchange failed');
    }

    const result = await response.json();

    if (result.accessToken) {
      // The backend has already exchanged the auth code. This helper only persists
      // backend-issued tokens for shared native session and push helpers.
      await storeBackendOAuthTokens(
        identifier,
        result.accessToken,
        result.refreshToken,
      );
    }
  };

  void run();
}, [identifier, v6.state]);
```

`storeBackendOAuthTokens` is optional for the core V6 flow. It does **not** exchange
authorization codes. Use it only after your backend has already exchanged the code,
verified the result, and returned backend-issued tokens that the shared native session
and push helpers should persist.

For backend implementation details, see:

- [Node.js backend quickstart](https://docs.hawcx.com/docs/v1/sdk-reference/backend/nodejs/quickstart)
- [Python backend quickstart](https://docs.hawcx.com/docs/v1/sdk-reference/backend/python/quickstart)

## Code Exchange in the App (apps without a backend)

An app with no backend of its own can redeem the code itself as a public OAuth client:
no client secret or key ships in the app. `HawcxTokenClient.exchangeCode` makes the same
`/oauth2/token` call as the backend SDKs' `exchangeCode`:

```tsx
import { HawcxTokenClient, HawcxTokenError } from '@hawcx/react-native-sdk';

const tokens = new HawcxTokenClient({
  baseUrl: 'https://api.hawcx.com', // same host as initialize()
  configId: '<YOUR_CONFIG_ID>',           // same value as projectApiKey
  clientId: '<YOUR_PUBLIC_CLIENT_ID>',
});

// When the V6 flow completes (v6.state.completed is a HawcxV6CompletedPayload):
const completed = v6.state.completed;
if (!completed) throw new Error('sign-in has not completed');
const { authCode, codeVerifier } = completed;
// codeVerifier is set unless you passed your own codeChallenge; then use your verifier.
if (!codeVerifier) throw new Error('no PKCE verifier');
const { claims, idToken, accessToken, expiresIn } = await tokens.exchangeCode(
  authCode,
  codeVerifier,
);
// claims.sub is the signed-in user. Keep the tokens in the Keychain / Keystore.
```

How it works:

- It posts `grant_type=authorization_code`, the code, the PKCE verifier and your
  `client_id` to `/oauth2/token`, with the `X-Config-Id` header. No secret, no client
  assertion.
- It returns `idToken`, its `claims`, and `accessToken`, `tokenType`, `expiresIn`,
  `scope` and `refreshToken` when the answer has them. Pass `accessToken` to
  `HawcxProfileClient` (below).
- It checks that the ID token is for your app: `aud` names your `clientId`, `sub` is
  present, `iss` matches the `issuer` option if you set it, and `nonce` matches
  `expectedNonce` if you pass one. It does not check the signature: the token came
  from the token endpoint over TLS (an answer redirected anywhere else is refused),
  which OIDC Core 3.1.3.7 accepts instead. It does not compare `exp` with the phone's
  clock: ID tokens are short-lived (a minute by default) and phone clocks drift. A
  server that receives the ID token must verify it in full.
- A code works once. On `network_error` or `timeout` the code may already be spent:
  start a new sign-in instead of retrying. After `unavailable`, retry once with the
  same code only if little time has passed; if that answers `invalid_grant`, start a
  new sign-in.
- Optional settings: `tokenEndpoint` (default `{baseUrl}/oauth2/token`),
  `revocationEndpoint` (default `{baseUrl}/oauth2/revoke`), `issuer`, `timeoutMs`
  (default 10000), and per call `redirectUri` and `expectedNonce`. The embedded V6 flow
  needs neither `redirectUri` nor `expectedNonce`.

Setup: in the Hawcx console, use an OAuth client of the same project as `configId`,
registered as a public client (no secret), and pass its client ID. The ID token's `aud`
is that client ID. A client from another project can't redeem the code and gets
`invalid_grant` on every sign-in.

Errors are `HawcxTokenError` with a `code`: `invalid_grant` (code spent, expired or the
verifier doesn't match: sign in again), `client_not_allowed` (unknown or malformed
client ID, or not a public client), `unavailable` (see `retryAfter`), `exchange_failed`, `id_token_invalid`,
`invalid_response`, `network_error`, `timeout`, `invalid_input`. Messages never contain
the code, the verifier or a token.

### Refresh and revoke

```tsx
// Before the access token runs out (expiresIn), get a new one:
const next = await tokens.refresh(refreshToken);
// Hawcx rotates refresh tokens: store next.refreshToken and drop the old one.

// On sign-out:
await tokens.revoke(refreshToken);
```

- `refresh` sends `grant_type=refresh_token` and your `client_id` to `/oauth2/token`.
  It returns `accessToken`, the rotated `refreshToken`, `tokenType`, `expiresIn` and
  `scope`. The optional `scope` narrows the grant and must include `openid`.
- Hawcx treats a second use of a spent refresh token as theft and revokes the whole
  token family, which signs the user out. Overlapping `refresh` calls with the same token
  share one request (with another `scope`, the later call fails with
  `refresh_in_progress` and sends nothing). That only covers calls in progress at the
  same time in this JavaScript runtime: read, refresh and store the token inside one
  lock in your app, and never refresh the same token from an app extension or a
  background task as well.
- After `unavailable` the refresh token is normally still live: retry after
  `retryAfter`. After `network_error`, `timeout` or `invalid_response` it may already
  have been rotated; if a retry answers `refresh_token_invalid`, the user signs in again.
- `revoke` posts the token to `/oauth2/revoke`. Hawcx revokes its whole chain and
  answers the same whether or not the token was live. Retry after `unavailable`,
  `network_error` or `timeout`.

Hawcx issues a refresh token only when refresh tokens are turned on for your project and
your OAuth client and the sign-in asked for the `offline_access` scope. Embedded
(`startV6Flow`) sign-ins don't receive refresh tokens yet; until they do, `exchangeCode`
returns no `refreshToken` and there is nothing to refresh or revoke.

Refresh and revoke errors use the same `HawcxTokenError`, with these codes as well:
`refresh_token_invalid` (spent, revoked or expired, the session ended, or refresh tokens
are off for the project or client: sign in again), `invalid_scope`, `refresh_not_allowed`
(the client may not use refresh tokens), `refresh_unavailable` (refresh tokens are off on
the server), `refresh_in_progress`, `refresh_failed` and `revoke_failed`. Treat
`refresh_failed` or `revoke_failed` with a `status` of 500 or more (a gateway error, say)
like `network_error`: don't sign the user out because of it.

Apps with a backend should keep sending the code to the backend, as above.

## Profile API (apps without a backend)

If your app redeems the authorization code itself as a public OAuth client (no client
secret, for example with `HawcxTokenClient` above), `HawcxProfileClient` reads and edits
the signed-in user's own Hawcx Profile and consents, and reads their audit trail. Pass it
the user's OAuth access token:

```tsx
import { HawcxProfileClient, HawcxProfileError } from '@hawcx/react-native-sdk';

const profiles = new HawcxProfileClient({
  baseUrl: 'https://api.hawcx.com', // same host as initialize()
  configId: '<YOUR_CONFIG_ID>',           // same value as projectApiKey
  clientId: '<YOUR_PUBLIC_CLIENT_ID>',
});

const me = await profiles.getMyProfile(accessToken);
const saved = await profiles.updateMyProfile(accessToken, { given_name: 'Ada' });

const { current } = await profiles.getMyConsents(accessToken);
await profiles.setMyConsent(accessToken, 'marketing:offers', {
  status: 'granted', // or 'withdrawn'
  source: 'app-settings',
});

const { items, nextCursor } = await profiles.getMyAudit(accessToken, { limit: 20 });

// On sign-out or user switch:
profiles.clearCache();
```

How it works:

- It exchanges the access token at `/oauth2/token` for a short-lived `profile:self`
  token (RFC 8693, audience `hx-profile`, no client assertion) and keeps it in memory
  only, never past the access token's own expiry. Concurrent calls share one exchange.
- It calls `/profile/v1/me` with that token. Every request, the exchange included,
  carries the `X-Config-Id` header the API gateway keys on.
- `updateMyProfile` sends only the fields you pass. Writable: `given_name`,
  `family_name`, `display_name`, `date_of_birth`, `gender`, `address`, `locale`,
  `timezone`; `null` clears a field. Email and phone are read-only.
- `getMyConsents` returns `current` (the latest consent for each purpose) and one page of
  `history`, oldest first. `getMyAudit` returns one page of `items`, newest first. Both take
  `{ limit, cursor }` (`limit` 1 to 200, default 50). Pass `nextCursor` back as `cursor` for
  the next page; it is `null` on the last one.
- `setMyConsent` takes `status` and optionally `lawful_basis`, `notice_version` and `source`.
  The purpose must be one your tenant has configured, otherwise it fails with
  `validation_failed`. Repeating the same call after a timeout records the consent once.
- If the service refuses a cached profile token, it exchanges once more and retries once.
- Optional settings: `tokenEndpoint` and `profileBaseUrl` (defaults derived from `baseUrl`),
  `audience` (default `hx-profile`, must match the tenant's profile API audience) and
  `timeoutMs` (default 10000, covers each whole request including its body).

Server requirements: the Hawcx OP must support the public-client token exchange, and
your OAuth client must have **Allow profile access for this app's own user** turned on.
Otherwise calls fail with `HawcxProfileError` code `exchange_not_enabled`.
`clientId` must be the client that redeemed the sign-in code: an unknown one reports
`exchange_failed` or `exchange_not_enabled`, depending on where the server rejects it, and
a different client of the same tenant reports `access_token_invalid` (which asks the app to
sign in again, so a misconfigured app loops). Check `error.detail` to tell these apart.

Errors are `HawcxProfileError` with a `code`: `exchange_not_enabled`,
`access_token_invalid` (sign in again), `exchange_failed`, `unauthorized`, `forbidden`,
`not_found`, `validation_failed` (see `fields`), `unavailable` (see `retryAfter`),
`http_error`, `invalid_response`, `network_error`, `timeout`, `invalid_input`. Messages
never contain tokens.

Apps with a backend should keep using the backend SDK's `ProfileClient` instead.

## QR Approvals and Web Login Helpers

The package also exposes helpers for QR approval and legacy web-login scans:

- `routeWebLoginScan(raw)`
- `approveV6Qr(rawPayload, identifier, options)`
- `useHawcxWebLogin()`

For protocol QR payloads, you can approve directly from React Native:

```tsx
import { approveV6Qr, routeWebLoginScan } from '@hawcx/react-native-sdk';

const route = routeWebLoginScan(scanValue);
if (route.kind === 'protocol_qr') {
  const result = await approveV6Qr(route.payload.raw, identifier, {
    rememberDevice: true,
  });

  console.log(result.outcome, result.payloadType);
}
```

## Existing V5 and Shared Helpers

The package still includes the older V5 auth surface for apps that already use it,
including:

- `authenticate`, `submitOtp`, `useHawcxAuth`
- `useHawcxWebLogin`
- `setPushDeviceToken`
- `notifyUserAuthenticated`
- `handlePushNotification`, `approvePushRequest`, `declinePushRequest`

Shared helpers such as `initialize` and `storeBackendOAuthTokens` remain available across
the current package surface.

That makes incremental migration possible: new V6 flows can live on
`useHawcxV6Auth` while existing utilities remain available in the same package.

## Example App

The `example/` directory contains the in-repo React Native reference app used during SDK
development:

```bash
cd example
npm install
npm run ios
# or
npm run android
```

Use it to validate V6 auth flows against your environment before integrating into your
own app.

## Documentation

- [V6 React Native guide](https://docs.hawcx.com/docs/v1/sdk-reference/frontend/react-native/sdk-v6)
- [V5 React Native guide](https://docs.hawcx.com/docs/v1/sdk-reference/frontend/react-native/sdk)
- [V6 iOS guide](https://docs.hawcx.com/docs/v1/sdk-reference/frontend/ios/sdk-v6)
- [V6 Android guide](https://docs.hawcx.com/docs/v1/sdk-reference/frontend/android/sdk-v6)
- [Node.js backend quickstart](https://docs.hawcx.com/docs/v1/sdk-reference/backend/nodejs/quickstart)
- [Python backend quickstart](https://docs.hawcx.com/docs/v1/sdk-reference/backend/python/quickstart)
- [Documentation home](https://docs.hawcx.com)

## Support

- [Website](https://www.hawcx.com)
- [Support Email](mailto:info@hawcx.com)
