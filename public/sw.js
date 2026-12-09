// Makes the dashboard installable as an app. It deliberately caches nothing:
// portfolio figures should always be live, and nothing private is stored on
// the device. Offline, it shows a short message instead of a browser error.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#1a1a1a;color:#fff;text-align:center;padding:16px"><div><h2>You\'re offline</h2><p>Connect to the internet to see the portfolio.</p></div>',
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        ),
    ),
  );
});

// Jarvis notifications: approvals waiting for a yes, and alerts. Approve and
// Decline buttons show where the device supports them (not on iPhone, where
// tapping opens the Approvals page instead).
self.addEventListener("push", (event) => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch { msg = { body: event.data ? event.data.text() : "" }; }
  const options = {
    body: msg.body || "",
    tag: msg.tag,
    icon: "/brand/apple-touch-icon.png",
    badge: "/brand/apple-touch-icon.png",
    data: { url: msg.url || "/approvals", approvalId: msg.approvalId || null, rentMonth: msg.rentMonth || null, rentKey: msg.rentKey || null, body: msg.body || "" },
    requireInteraction: !!(msg.approvalId || msg.rentKey),
    actions: msg.approvalId
      ? [{ action: "approve", title: "Approve" }, { action: "decline", title: "Decline" }]
      : msg.rentKey
        ? [{ action: "rent-paid", title: "✓ Yes, paid" }, { action: "rent-not-yet", title: "Not yet" }]
        : [],
  };
  event.waitUntil(self.registration.showNotification(msg.title || "Jarvis", options));
});

self.addEventListener("notificationclick", (event) => {
  const { url, approvalId, rentMonth, rentKey, body } = event.notification.data || {};
  event.notification.close();
  // Rent: "Yes, paid" ticks it off without opening the app; "Not yet" just closes.
  if (rentKey && event.action === "rent-not-yet") return;
  if (rentKey && event.action === "rent-paid") {
    event.waitUntil(
      fetch("/api/rent-checklist", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month: rentMonth, key: rentKey, paid: true }) })
        .then((r) => { if (!r.ok) throw new Error(String(r.status)); })
        .then(() => self.registration.showNotification("Jarvis", { body: `Ticked off ✓ ${(body || "").split(":")[0]}`, tag: `rent-done-${rentKey}` }))
        .catch(() => self.clients.openWindow(url || "/rent")),
    );
    return;
  }
  if (approvalId && (event.action === "approve" || event.action === "decline")) {
    event.waitUntil(
      fetch(`/api/approvals/${approvalId}/${event.action}`, { method: "POST", credentials: "same-origin" })
        .then((r) => r.json().catch(() => ({})))
        .then((out) =>
          self.registration.showNotification("Jarvis", {
            body: out.error ? `Couldn't do that: ${out.error}` : out.approval && out.approval.status === "approved" ? `Done. ${out.approval.result || ""}` : "Okay, declined.",
            tag: `approval-${approvalId}`,
          }),
        )
        .catch(() => self.clients.openWindow(url || "/approvals")),
    );
    return;
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const target = url || "/approvals";
      const w = wins.find((x) => "focus" in x);
      if (!w) return self.clients.openWindow(target);
      // navigate() fails for a window this worker doesn't control: open the page instead.
      return w.focus().then((f) => (f || w).navigate(target)).catch(() => self.clients.openWindow(target));
    }),
  );
});
