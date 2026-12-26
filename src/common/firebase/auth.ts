import {
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  signInAnonymously,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  linkWithCredential,
  signInWithCredential,
  EmailAuthProvider,
  GoogleAuthProvider,
  signOut as firebaseSignOut,
  onAuthStateChanged,
  type Auth,
  type AuthCredential,
  type User,
} from "firebase/auth";

import type { FirebaseApp } from "firebase/app";

import { getFirebaseApp } from "./app";

export interface CloudUser {
  uid: string;
  email: string | null;
  isAnonymous: boolean;
}

function toCloudUser(user: User): CloudUser {
  return { uid: user.uid, email: user.email, isAnonymous: user.isAnonymous };
}

let instance: Auth | null = null;

// Not getAuth(): on phones and in Safari that also prepares Firebase's own
// sign-in popup, by loading a Google script into the page. Its answer never
// reaches an extension's content script, so signing in waited forever there.
// The popup isn't used here anyway.
function getAuth(app: FirebaseApp): Auth {
  instance ??= initializeAuth(app, {
    persistence: [
      indexedDBLocalPersistence,
      browserLocalPersistence,
      browserSessionPersistence,
    ],
  });
  return instance;
}

function requireAuth(): Auth {
  const app = getFirebaseApp();
  if (!app) throw new Error("Firebase is not configured");
  return getAuth(app);
}

// One change of account at a time, in the order they were asked for. On a slow
// connection the automatic anonymous sign-in could still be running when the
// person signed in, and then either replace their account when it finished or
// not be there yet to be upgraded.
const TURN_TIMEOUT_MS = 75_000;

async function atMost(ms: number, wait: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([wait, timeout]);
  clearTimeout(timer!);
}

let lastChange: Promise<unknown> = Promise.resolve();

function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const result = lastChange.then(change);
  // A request that never ends must not block the ones after it for good.
  lastChange = atMost(TURN_TIMEOUT_MS, result.catch(() => {}));
  return result;
}

// Firebase never answers if it couldn't read the saved session (a full disk,
// for example), which would hold up everything after it. Restoring can include
// a request of its own, so this is longer than Firebase's limit for one.
const RESTORE_TIMEOUT_MS = 65_000;

let restored = false;
let restoring: Promise<void> | null = null;

// Resolves to false if it is still unknown whether there is a saved session.
async function sessionRestored(auth: Auth): Promise<boolean> {
  restoring ??= atMost(
    RESTORE_TIMEOUT_MS,
    auth.authStateReady().then(() => {
      restored = true;
    })
  );
  await restoring;
  return restored;
}

// The extension signs in anonymously the moment the offscreen document
// loads (see waitForAuthReady), so there's always a signed-in user with
// cloud backup working before the person ever opens the popup. Signing up
// or signing in with a real credential should upgrade that same anonymous
// account in place (same uid, same Firestore documents) rather than
// starting a new one — unless that credential already belongs to a
// different account (e.g. signing into Google on a second device that
// already has its own anonymous account), in which case we fall back to
// switching into the existing account instead.
async function linkOrSignIn(credential: AuthCredential): Promise<CloudUser> {
  const auth = requireAuth();
  await sessionRestored(auth);
  const current = auth.currentUser;

  if (current?.isAnonymous) {
    try {
      const result = await linkWithCredential(current, credential);
      return toCloudUser(result.user);
    } catch (err: any) {
      if (err?.code !== "auth/credential-already-in-use") throw err;
    }
  }

  const result = await signInWithCredential(auth, credential);
  return toCloudUser(result.user);
}

export const signUp = (email: string, password: string) =>
  inTurn(() => createAccount(email, password));

export const signIn = (email: string, password: string) =>
  inTurn(async () => {
    const auth = requireAuth();
    await sessionRestored(auth);
    const { user } = await signInWithEmailAndPassword(auth, email, password);
    return toCloudUser(user);
  });

async function createAccount(
  email: string,
  password: string
): Promise<CloudUser> {
  const auth = requireAuth();
  await sessionRestored(auth);

  if (auth.currentUser?.isAnonymous) {
    return linkOrSignIn(EmailAuthProvider.credential(email, password));
  }

  const credential = await createUserWithEmailAndPassword(
    auth,
    email,
    password
  );
  return toCloudUser(credential.user);
}

// Takes the Google OAuth access token as a param rather than fetching it
// itself with chrome.identity.getAuthToken(): that API only exists in
// privileged extension pages (background, popup), not in this content
// script running inside the offscreen document's iframe, even though the
// iframe lives inside the extension's own offscreen.html. See
// BackgroundService.getGoogleAuthToken() for where the token actually
// comes from.
export const signInWithGoogle = (accessToken: string) =>
  inTurn(() => linkOrSignIn(GoogleAuthProvider.credential(null, accessToken)));

// Signs out of the current (real) account and immediately starts a fresh
// anonymous session, so cloud backup keeps working right away instead of
// leaving the extension signed out until the next offscreen document reload.
export const signOutUser = () => inTurn(startOver);

async function startOver(): Promise<CloudUser | null> {
  const app = getFirebaseApp();
  if (!app) return null;

  const auth = getAuth(app);
  await firebaseSignOut(auth);

  try {
    const credential = await signInAnonymously(auth);
    return toCloudUser(credential.user);
  } catch (err) {
    logger.error("Anonymous sign-in after sign-out failed.", err);
    return null;
  }
}

// Also reports changes made by other tabs that share the session.
export function onUserChange(callback: (user: CloudUser | null) => void) {
  onAuthStateChanged(requireAuth(), (user) =>
    callback(user && toCloudUser(user))
  );
}

// Firebase Auth restores a persisted session asynchronously, so
// `auth.currentUser` is unreliable immediately after init. This resolves
// once the SDK has finished restoring (or confirmed there's nothing to
// restore), which only happens once per offscreen document lifetime. If
// there's nothing to restore, it signs in anonymously so cloud backup is
// active immediately with no login step required.
export const waitForAuthReady = () => inTurn(restoreOrStart);

async function restoreOrStart(): Promise<CloudUser | null> {
  const app = getFirebaseApp();
  if (!app) return null;

  const auth = getAuth(app);
  const known = await sessionRestored(auth);
  if (auth.currentUser) return toCloudUser(auth.currentUser);
  // Starting a new session now could replace the saved one.
  if (!known) return null;

  try {
    const credential = await signInAnonymously(auth);
    return toCloudUser(credential.user);
  } catch (err) {
    logger.error("Anonymous sign-in failed.", err);
    return null;
  }
}
