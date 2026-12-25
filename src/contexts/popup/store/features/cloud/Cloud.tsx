import { useAppSelector, useAppDispatch } from "@/contexts/popup/hooks";
import {
  fetchCloudStatusAsync,
  cloudSignInAsync,
  cloudSignUpAsync,
  cloudSignInWithGoogleAsync,
  cloudSignOutAsync,
  selectCloudConfigured,
  selectCloudLoading,
  selectCloudUser,
} from "./cloudSlice";

import style from "./Cloud.module.scss";

export const Cloud = ({}: Cloud.Props) => {
  const dispatch = useAppDispatch();
  const loading = useAppSelector(selectCloudLoading);
  const configured = useAppSelector(selectCloudConfigured);
  const user = useAppSelector(selectCloudUser);

  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    dispatch(fetchCloudStatusAsync());
  }, []);

  const onSignIn = async () => {
    setSubmitting(true);
    await dispatch(cloudSignInAsync({ email, password }));
    setSubmitting(false);
  };

  const onSignUp = async () => {
    setSubmitting(true);
    await dispatch(cloudSignUpAsync({ email, password }));
    setSubmitting(false);
  };

  const onSignInWithGoogle = async () => {
    setSubmitting(true);
    await dispatch(cloudSignInWithGoogleAsync());
    setSubmitting(false);
  };

  const onSignOut = () => {
    dispatch(cloudSignOutAsync());
  };

  if (!configured && !loading) {
    return (
      <div className={style.cloud}>
        <p className={style.hint}>Cloud sync is not configured in this build.</p>
      </div>
    );
  }

  const linked = !!user && !user.isAnonymous;

  return (
    <Loading loading={loading} overlay spinnerSize="2rem">
      <div className={style.cloud}>
        {linked ? (
          <div className={style.status}>
            <FontIcon icon="user" className={style.icon} />
            <span className={style.email}>{user!.email}</span>
            <Button className={style.signOutBtn} onClick={onSignOut}>
              <FontIcon icon="logout" title="Sign out" />
            </Button>
          </div>
        ) : (
          <>
            <div className={style.status}>
              <FontIcon icon="cloud" className={style.icon} />
              <span className={style.email}>
                {user
                  ? "Cloud backup active (not linked)"
                  : "Cloud not reachable right now"}
              </span>
            </div>
            <div className={style.form}>
              <input
                type="email"
                placeholder="Email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
              />
              <input
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
              <div className={style.actions}>
                <Button
                  onClick={onSignIn}
                  disabled={submitting || !email || !password}
                >
                  Sign in
                </Button>
                <Button
                  onClick={onSignUp}
                  disabled={submitting || !email || !password}
                >
                  Create account
                </Button>
              </div>
              <Button
                className={style.btn}
                onClick={onSignInWithGoogle}
                disabled={submitting}
              >
                Continue with Google
              </Button>
              <p className={style.hint}>
                {user
                  ? "Your data is already backed up to the cloud automatically on this device."
                  : "Your data is saved on this device and will be backed up once the cloud can be reached."}{" "}
                Link a Google or email account only if you want
                to access it from another device too.
              </p>
            </div>
          </>
        )}
      </div>
    </Loading>
  );
};

namespace Cloud {
  export interface Props {}
}
