import dotenv from "dotenv";

import { globalCache } from "./globalCache";
import { LoginPage } from "../pages/login";

import type { Browser } from "@playwright/test";

export interface Credentials {
  email: string;
  password: string;
}

export const login = async (
  browser: Browser,
  { email, password }: Credentials
) => {
  return globalCache.get("auth-cookies", { ttl: "1 day" }, async () => {
    const page = await browser.newPage();
    const loginPage = new LoginPage(page);

    await loginPage.clearCookies();

    // mapgenie.io
    await loginPage.gotoMapgenieLoginPage();

    await loginPage.emailInput.fill(email);
    await loginPage.passwordInput.fill(password);
    await loginPage.submitButton.click();

    // rdr2map.com. Since November 2026 its "Login" goes through mapgenie.io
    // and shares that session, so after the login above it sends you straight
    // back to the map with no form. Only fill the form if there is one.
    await loginPage.gotoRdr2mapLoginPage();

    if (await loginPage.hasLoginForm()) {
      await loginPage.emailInput.fill(email);
      await loginPage.passwordInput.fill(password);
      await loginPage.submitButton.click();
    }

    await page.reload();

    return loginPage.cookies();
  });
};

export const getCredentials = (): Credentials => {
  // .env is optional: CI (and anyone else exporting MG_EMAIL/MG_PASSWORD
  // directly into the environment, e.g. from GitHub Actions secrets) has no
  // .env file at all, so only fall back to it, don't require it.
  const config = dotenv.config();

  const email = process.env.MG_EMAIL ?? config.parsed?.MG_EMAIL;
  const password = process.env.MG_PASSWORD ?? config.parsed?.MG_PASSWORD;

  if (!email || !password) {
    throw new Error(
      "MG_EMAIL and MG_PASSWORD environment variables are required"
    );
  }

  return { email, password };
};
