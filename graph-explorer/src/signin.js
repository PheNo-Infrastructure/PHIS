// Signing in, for both pages. The server refuses a call with "X-Sign-In: 1" before doing anything, so after the person has
// signed in to PHIS the same call can simply be made again; nothing on the page is reloaded or lost. Loaded before the
// pages' own fetch wrappers, so a repeated change still carries their write header.
{
  const nativeFetch = window.fetch.bind(window);
  const refused = (res) => res.headers.get("x-sign-in") === "1";
  let who; // the account this page was filled for
  let waiting; // one dialog, shared by every refused call
  // Links to PHIS go to the tab named "phis", so there is only ever one. A tab that now shows the portal (the PHIS menu
  // button turns that very tab into one) must give the name up, or the next link would replace the work in it.
  if (window === window.top) window.name = "portal";
  // A link to PHIS switches to the PHIS tab as it was left; it only loads a page there when the link names one
  // (an item, or data-load), or there was no PHIS in it. Ctrl+click and the like still do what the browser does.
  addEventListener("click", (e) => {
    const link = e.target.closest?.('a[target="phis"]');
    if (!link || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const tab = window.open("", "phis");
    if (!tab) return;
    e.preventDefault();
    let there = "";
    try { there = tab.location.pathname; } catch { /* it has left for another site */ }
    if (link.getAttribute("href") !== "/app/" || "load" in link.dataset || !there.startsWith("/app")) tab.location.assign(link.href);
    tab.focus();
  });

  // Nothing to show an account without rights. A new sign-in carries new rights, so the page starts over once one appears.
  let blocked;
  const noRights = () => {
    if (blocked) return;
    blocked = show("Your PHIS account has no rights yet. Ask a PHIS administrator to give it a profile, then log out and in again in PHIS.", "Open PHIS");
    const ask = async () => {
      const res = await nativeFetch("api/whoami", { cache: "no-store" }).catch(() => null);
      if (res?.ok && !(await res.json()).noRights) return location.reload();
      setTimeout(ask, 3000);
    };
    setTimeout(ask, 3000);
  };

  // False when somebody else is signed in: what is on the page is not theirs, so it starts over.
  const seen = (me) => {
    if (me.service) return true;
    document.body.classList.add("own-login"); // signed in as oneself: PHIS is at the same address, so link to it
    if (who && me.account !== who) { location.reload(); return false; }
    who = me.account;
    if (me.noRights) noRights();
    const label = document.getElementById("who");
    if (label) label.textContent = me.name;
    return true;
  };

  // A dialog that stays until the script itself takes it away (a second Escape closes a modal despite "cancel").
  const show = (text, linkText) => {
    const dialog = document.createElement("dialog");
    dialog.id = "signin";
    dialog.style.cssText = "max-width:340px;padding:20px 24px;border:1px solid #bbb;border-radius:8px;font:inherit;line-height:1.5";
    dialog.innerHTML = '<p></p><p><a href="/app/" target="phis" data-load></a></p>';
    dialog.querySelector("p").textContent = text;
    dialog.querySelector("a").textContent = linkText;
    dialog.addEventListener("cancel", (e) => e.preventDefault());
    const keepOpen = () => { if (dialog.isConnected) dialog.showModal(); };
    dialog.addEventListener("close", keepOpen);
    document.body.append(dialog);
    dialog.showModal();
    return () => { dialog.removeEventListener("close", keepOpen); dialog.close(); dialog.remove(); };
  };

  const signIn = () => waiting ??= new Promise((resolve) => {
    const close = show("Sign in to PHIS to continue. Your work on this page is kept.", "Sign in to PHIS");
    const ask = async () => {
      const res = await nativeFetch("api/whoami", { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return void setTimeout(ask, 3000);
      if (!seen(await res.json())) return;
      close();
      waiting = undefined;
      resolve();
    };
    setTimeout(ask, 3000);
  });

  window.fetch = async (url, init) => {
    const res = await nativeFetch(url, init);
    if (!refused(res)) return res;
    await signIn();
    return nativeFetch(url, init);
  };

  // Who is signed in, when the page opens and each time it is returned to.
  const check = async () => {
    const res = await window.fetch("api/whoami", { cache: "no-store" }).catch(() => null);
    if (res?.ok) seen(await res.json());
  };
  addEventListener("focus", check);
  check();
}
