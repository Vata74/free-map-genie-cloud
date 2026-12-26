import { createSlice } from "@reduxjs/toolkit";
import { createAppAsyncThunk } from "../../typed";
import { toastr } from "react-redux-toastr";

export interface CloudUser {
  uid: string;
  email: string | null;
  isAnonymous: boolean;
}

export interface CloudState {
  configured: boolean;
  loading: boolean;
  user: CloudUser | null;
}

const initialState: CloudState = {
  configured: false,
  loading: true,
  user: null,
};

// If the backend goes away halfway, its answer never comes. Give the buttons
// back instead of leaving them disabled.
const SIGN_IN_TIMEOUT_MS = 90_000;
const STATUS_TIMEOUT_MS = 15_000;

class TooSlowError extends Error {}

function answerInTime<T>(
  request: Promise<T>,
  ms = SIGN_IN_TIMEOUT_MS
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TooSlowError("The cloud took too long to answer.")),
      ms
    );
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}

// It may still finish on its own after we stop waiting for it.
const showError = (error: unknown, message: string) =>
  toastr.error(
    "Error",
    error instanceof TooSlowError
      ? "The cloud is taking too long. Open this menu again in a moment."
      : message
  );

const PENDING_KEY = "fmgPendingGoogleToken";

async function takePendingGoogleToken(): Promise<string | null> {
  try {
    const stored = (await browser.storage.local.get(PENDING_KEY))[PENDING_KEY] as
      | { accessToken: string; savedAt: number }
      | undefined;
    if (!stored) return null;
    await browser.storage.local.remove(PENDING_KEY);
    return Date.now() - stored.savedAt < 60_000 ? stored.accessToken : null;
  } catch {
    return null;
  }
}

export const fetchCloudStatusAsync = createAppAsyncThunk<
  { configured: boolean; user: CloudUser | null },
  void
>("cloud/fetchStatus", async (_, { extra: { services } }) => {
  try {
    const configured = await services.backend.cloudIsConfigured();
    if (!configured) return { configured, user: null };

    // A Google sign-in that was cut short because the popup closed (Firefox).
    const pendingToken = await takePendingGoogleToken();
    if (pendingToken) {
      try {
        const user = await answerInTime(
          services.backend.cloudSignInWithGoogle(pendingToken)
        );
        return { configured, user };
      } catch (e) {
        showError(e, "Failed to sign in with Google");
        logger.error("Failed to finish the Google sign-in", e);
      }
    }

    const user = await answerInTime(
      services.backend.cloudGetUser(),
      STATUS_TIMEOUT_MS
    ).catch((e) => {
      logger.error("Failed to get the cloud user", e);
      return null;
    });
    return { configured, user };
  } catch (e) {
    logger.error("Failed to fetch cloud sync status", e);
    return { configured: false, user: null };
  }
});

export const cloudSignUpAsync = createAppAsyncThunk<
  CloudUser | undefined,
  { email: string; password: string }
>("cloud/signUp", async ({ email, password }, { extra: { services } }) => {
  try {
    return await answerInTime(services.backend.cloudSignUp(email, password));
  } catch (e) {
    showError(e, "Failed to create account");
    logger.error("Failed to sign up", e);
    return undefined;
  }
});

export const cloudSignInAsync = createAppAsyncThunk<
  CloudUser | undefined,
  { email: string; password: string }
>("cloud/signIn", async ({ email, password }, { extra: { services } }) => {
  try {
    return await answerInTime(services.backend.cloudSignIn(email, password));
  } catch (e) {
    showError(e, "Failed to sign in");
    logger.error("Failed to sign in", e);
    return undefined;
  }
});

export const cloudSignInWithGoogleAsync = createAppAsyncThunk<
  CloudUser | undefined,
  void
>("cloud/signInWithGoogle", async (_, { extra: { services } }) => {
  try {
    const accessToken = await services.background.getGoogleAuthToken();
    await takePendingGoogleToken();
    return await answerInTime(
      services.backend.cloudSignInWithGoogle(accessToken)
    );
  } catch (e) {
    showError(e, "Failed to sign in with Google");
    logger.error("Failed to sign in with Google", e);
    return undefined;
  }
});

export const cloudSignOutAsync = createAppAsyncThunk<
  CloudUser | undefined,
  void
>("cloud/signOut", async (_, { extra: { services } }) => {
  try {
    return (await services.backend.cloudSignOut()) ?? undefined;
  } catch (e) {
    toastr.error("Error", "Failed to sign out");
    logger.error("Failed to sign out", e);
    return undefined;
  }
});

export const cloudSlice = createSlice({
  name: "cloud",
  initialState,
  reducers: {},
  extraReducers: (builder) => {
    builder
      .addCase(fetchCloudStatusAsync.pending, (state) => {
        state.loading = true;
      })
      .addCase(fetchCloudStatusAsync.fulfilled, (state, action) => {
        state.configured = action.payload.configured;
        state.user = action.payload.user;
        state.loading = false;
      })
      .addCase(cloudSignUpAsync.fulfilled, (state, action) => {
        if (action.payload) state.user = action.payload;
      })
      .addCase(cloudSignInAsync.fulfilled, (state, action) => {
        if (action.payload) state.user = action.payload;
      })
      .addCase(cloudSignInWithGoogleAsync.fulfilled, (state, action) => {
        if (action.payload) state.user = action.payload;
      })
      .addCase(cloudSignOutAsync.fulfilled, (state, action) => {
        state.user = action.payload ?? null;
      });
  },
  selectors: {
    selectCloudConfigured: (state) => state.configured,
    selectCloudLoading: (state) => state.loading,
    selectCloudUser: (state) => state.user,
  },
});

export const {} = cloudSlice.actions;

export const { selectCloudConfigured, selectCloudLoading, selectCloudUser } =
  cloudSlice.selectors;

export default cloudSlice.reducer;
