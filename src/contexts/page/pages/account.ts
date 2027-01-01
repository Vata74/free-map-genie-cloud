import { Page } from "./page";

export class AccountPage extends Page {
  // The account page of a game says "Free" and offers an upgrade, while FMG has
  // the Pro features of its maps unlocked. Only the label changes. MapGenie's
  // own account page, about the MapGenie+ membership, stays as it is.
  public start() {
    const upgrade = document.querySelector(
      '.account-membership-cta a[href$="/upgrade"]'
    );
    const panel = upgrade?.closest(".account-panel");
    const badge = panel?.querySelector(".account-badge.is-basic");
    if (!upgrade || !panel || !badge) return;

    badge.classList.replace("is-basic", "is-pro");
    badge.textContent = "PRO";

    const note = panel.querySelector(".account-membership-note");
    if (note) note.textContent = "Unlocked by Free Map Genie.";

    upgrade.closest(".account-membership-cta")?.remove();
  }

  public info(): Record<string, any> {
    return {};
  }
}
